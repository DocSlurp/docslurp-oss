# OCR

OCR reads text from scanned pages and images. It parses customer bytes, so where it runs is an explicit operator
choice, and every mode fails closed: a read that cannot run where the operator put it fails the page. It never moves
to a weaker boundary or to another reader.

## Engine and models

- The engine is PaddleOCR PP-OCRv6 `small` (detection and a multilingual recogniser for Chinese, Japanese, English
  and Latin-script languages), plus PP-OCRv5 mobile recognisers for Korean, East Slavic Cyrillic, Arabic, Devanagari,
  Greek and Thai. They run on CPU through RapidOCR 3.10.0 and onnxruntime.
- Every read goes through one fixed program, `worker/scripts/docslurp_ocr.py` (protocol `docslurp-ocr@1`). The VM
  provider and the local sandbox run the same program with the same arguments. Nothing in a job is a free-form flag.
- The eight model files are pinned by sha256 in `worker/ocr-models.json` (RapidOCR's v3.10.0 ONNX exports, Apache-2.0,
  84 MB in total). The CLI loads models only by explicit path and refuses a missing or mismatched file (exit 3).
  Nothing downloads a model at runtime: images bake them read-only, and `--self-test` checks them.
- No document extractor OCRs, and none links an OCR engine (see [Tesseract](#tesseract)).

## Modes

`DOCSLURP_OCR_MODE` selects where OCR runs.

| Mode | Default | Where OCR runs | Without what it needs |
| --- | --- | --- | --- |
| `vm` | when `DOCSLURP_PROFILE=service` | An extractor plugin's `sandboxedOcr` provider, in a VM or microVM that may be warm and shared across jobs ([Extractor plugins](extractor-plugins.md#ocr-provider-sandboxedocr)). | No provider: the worker refuses to start. A failed VM read fails the page. |
| `local` | never | `docslurp_ocr.py` under the worker's parser sandbox (bubblewrap). Customer-owned self-hosting only. | Refused at startup unless `DOCSLURP_PROFILE=selfhost`. A missing venv or model fails the read. |
| `hosted` | never | A hosted vision model reads the stored image bytes as uploaded (PNG, JPEG or WebP, up to 20 MiB). | Anything that would need host decoding, rasterising or resizing (PDF pages, TIFF, other formats) is refused and the page fails. |
| `off` | outside production | Nowhere. | Pages that need OCR get no OCR text. |

An unknown value stops the worker at startup. The worker logs its choice once: `[ocr] mode=vm profile=service
boundary=vm`.

### Service and self-hosted profiles

`DOCSLURP_PROFILE` (`service`, `selfhost` or `dev`; [Deployment profile](../self-host/deployment-profile.md)) says who owns the files and the machine. The deprecated `DOCSLURP_SERVICE_PROFILE` (`service`, `self-hosted`) is still read in this release.

- `service`: the operator processes other people's files. OCR of those files must run behind a VM boundary, so only
  `vm`, `hosted` and `off` start. `local` is refused at startup.
- `self-hosted`: the customer runs DocSlurp on their own machine for their own files. `local` is allowed.
- Unset: treated like `service` for `local`, which is refused.

The parser sandbox is defense in depth on the worker's own kernel, not a VM boundary ([Parser sandbox
providers](../self-host/sandbox-providers.md)). That is why `local` needs the customer to own both sides.

To opt into local OCR on a self-hosted full worker, set:

```sh
DOCSLURP_PROFILE=selfhost
DOCSLURP_OCR_MODE=local
```

No image sets either variable. The full worker image (`Dockerfile.full`) bakes the runtime and sets
`DOCSLURP_OCR_PYTHON` and `DOCSLURP_OCR_MODEL_DIR`. The lean image has no OCR engine. Outside Docker,
`scripts/install-ocr-runtime.sh` (or `scripts/setup-cli-linux.sh --with-ocr`) builds the same runtime under
`~/.cache/docslurp/ocr` and prints the variables to set. `scripts/check-worker-prerequisites.mjs` runs the CLI's
self-test whenever the runtime is present, and fails when `local` is set without it.

## What fails closed

- `vm` without a provider, or with one whose `assertConfigured()` throws: the worker does not start.
- `local` under `DOCSLURP_PROFILE=service` or with the profile unset: the worker does not start.
- A `sandboxedOcr` provider plugin loaded with `DOCSLURP_PROFILE` unset, or with `DOCSLURP_OCR_MODE=local` under
  any profile: the worker does not start, and the local runner refuses every job.
- A refused or invalid OCR read (a CLI refusal, a model-pin mismatch, hostile input, a result that fails validation):
  the page fails, without another read of the same bytes, and is recorded as such (`ocr-failed-pages`). Vision page
  selection and the page router skip it; in the router the assignment fails as `ocr-boundary-failed` and never reaches
  the project-model fallback or a cascade. It is not read by a hosted model instead, and an escalation read is never a
  substitute for a read that did not happen. Scan fill stops after three refused batches in a row and fails the
  remaining scanned pages unread.
- An OCR read that could not run (VM creation, capacity, a deadline, a provider that is not ready) is not the page's
  fault: scan fill fails the activity with a retryable `OcrInfrastructureError`, and Temporal retries it with back-off.
  A VM provider marks a deterministic refusal by throwing an error with `ocrRefused: true`; any other error retries.
- A job that names more pages than its frame cap returns the rest as unread pages, which fail; a result that claims
  truncation for a job within its cap is refused. No requested page is left neither read nor failed.
- A blank page is a read with no text: the result names only the detector model, and nothing is charged for it.
- Output from the boundary is untrusted. The host validates the JSON result against the shared schema (bounded fields,
  unknown keys refused) and checks frame numbers, image names and text sizes again. Escalation PNGs are checked by
  signature and size; the host does not decode them.
- `hosted` mode never decodes, rasterises or resizes on the host; inputs that would need it are refused.

## Sizing

One OCR call holds about 1.4 to 1.7 GB RSS at full A4 resolution. The CLI scales every frame so its long edge is at
most `DOCSLURP_OCR_MAX_LONG_EDGE` (default 2000 px, 640 to 4000), which bounds that. `DOCSLURP_OCR_MAX_CONCURRENT`
(default 1) caps concurrent OCR jobs per worker process; plan memory as that many calls on top of the worker. In `vm`
mode the memory is the VM's, not the worker's.

An uploaded image spends its extraction waiting on remote compute: the OCR VM, then a page reader when one is configured.
By default each waiting image still holds one of the run's document slots (`WORKER_DOC_CONCURRENCY`), which are sized for
host memory, so a run of images reaches the reader a few at a time. `DOCSLURP_EXTRACT_IMAGE_CONCURRENCY` (1 to 32, unset by
default, `vm` mode only) gives single images of up to 32 MiB slots of their own, that many per extract activity. PDFs, Office
files, multi-frame and larger images keep the ordinary slots. The lanes of all activities in a worker
process share at most half of the memory it has free when the first starts, at 96 MiB an image; a lane does nothing when that is no wider than the ordinary slots. What it starts is still
bounded by `DOCSLURP_OCR_MAX_CONCURRENT` for the process and by the provider's own admission. While it is on, a freed OCR slot
goes to the waiting organization that holds the fewest, oldest first, so one run's images do not queue ahead of everyone else.

A scanned PDF is read in 32-page batches. `DOCSLURP_OCR_DOC_PARALLEL` (default 1, 1 to 16) keeps that many of one
document's batches in flight at once, still within `DOCSLURP_OCR_MAX_CONCURRENT` for the whole process. Batches are sent
in document order, and each is authorized before its job starts against the run's balance, counting the pages of batches
still in flight, so a wider document never reads pages the run could not pay for. A page is charged once per run whatever
order its batch finishes in. An infrastructure failure, a refusal for funds or a cancellation stops new batches, lets the
ones in flight finish (they are kept for the retry), then fails the activity. Each job carries the pages of its document
still waiting for a batch (`documentQueuedPages` on the provider's run context), a placement hint for providers.

A cap above the 2000 px default is an operator opt-in, off unless set. It buys detail on small print at the cost of more
VM time and memory per page (a VM provider may need a larger size above 3000 px). A page still bills one Scan page,
whatever the cap. The worker logs `[ocr] long-edge-opt-in` at startup when it is set, and the VM's time is recorded on
the usage ledger as for every read.

## Languages

`DOCSLURP_OCR_LANGUAGE` is the worker's default for projects left on `auto`. It takes `auto` or three-letter codes
such as `eng` or `eng+deu`; anything else stops the worker at startup. Codes map to recogniser families. Under `auto`
the CLI tries `multi` first and then other families while a page's confidence stays low, up to
`DOCSLURP_OCR_MAX_ATTEMPTS` (default 3, 1 to 7). A named language tries only its own families. Scripts no recogniser
covers (for example Hebrew, Bengali, Tamil) are read by `multi` and always escalated.

## Escalation

After a `vm` or `local` read, some pages get an extra hosted read: degraded and low-confidence pages, pages read with
the Arabic or Devanagari (Hindi) recogniser, and pages in a script no recogniser covers.

- The readers are GLM 5.3 Flash, then Qwen4 35B A3B on DeepInfra (below). `DOCSLURP_OCR_ESCALATION_MODEL` names one reader instead.
- `DOCSLURP_OCR_ESCALATION=on` turns it on; it is off unless set. The model must be a hosted, priced route
  (DeepInfra, OpenRouter or OpenAI); a local or private one is refused.
- It has its own per-document page budget (`DOCSLURP_OCR_ESCALATION_MAX_PAGES`, default 25), its own ledger entries,
  the run's cost cap, the project privacy mode and the run's vision attempt guard. The budget counts the document's
  pages in the guard's durable attempt ledger (`vision_run_attempts`, purpose `ocr`), so an activity retry or a worker
  restart does not reset it.
- It reads the PNG the OCR boundary wrote. The host produces no image for it.
- A skipped or failed escalation keeps the recogniser's text. Escalation never stands in for a missing VM.

`hosted` mode uses the same reader, budget and guards for its reads.


Escalation reads survive activity retries. Each hosted call is persisted as it returns (`ocr_escalation_reads`, migration 0129, deleted with its run): a retried activity reuses a page's completed read instead of calling the provider again, and re-records every earlier call's usage under its original id, so a call's provider cost is recorded exactly once even when the activity that made it failed before its checkpoint. A call that does repeat (the first one failed) is recorded again with its own cost and counts against `DOCSLURP_OCR_ESCALATION_MAX_ATTEMPTS`. Escalation rows bill 0 credits and keep their cost as `providerCostCents`, which the provider-cost loss alert reads.

## Page reader

`DOCSLURP_AUTO_SCAN_PAGE_READER=on` opts into reader-first transcription for scan pages of Auto PDFs.
It requires VM OCR, VM-only PDF rendering, and `DOCSLURP_OCR_PAGE_READER=all`. Native text extraction identifies
the pages to try. An isolated renderer makes the PNGs, and the registered reader transcribes them within the
project's privacy and provider-region policy. A compatible provider can try another ready host for pages it
never dispatched to a failed host. Unread pages may go through the guarded hosted escalation route
when enabled and funded, followed by VM OCR. The hosted escalation is a Vision read. A nonblank scan that still
has no usable output is recorded as a failed read. The default is off.

A reader with warm start (see "Warm start") serves these pages only once it is warm for the run: until the run's
reader pages in one worker process reach the warm threshold, its scans keep VM OCR. Each such batch logs
`[ocr] auto-pdf-scan warm-summary ... route=auto-scan` with `readerPages` and the pages that kept VM OCR, so a run's
reader coverage is visible. To measure the reader on small evaluation batches, which stay far below the production
threshold, `DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS` (comma-separated organization ids) limits the reader to those
organizations, and `DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES` (1 to 1000000) sets this route's threshold for
them. The threshold override is refused at startup without the organization list.

A reader read that is only figure descriptions is set aside, and the page goes to VM OCR. So is a read that holds a
table, unless `DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES=reader`. With the default `ocr`, a table scan takes the same route
as with the reader off: VM OCR, then the table read its OCR table evidence selects. Under `ocr` the route also offers
the reader to decline table pages before reading them (`declineTables`, [Extractor plugins](extractor-plugins.md#page-image-reader-pageimagereader)),
so a reader with a cheap table check does not spend a read the rule would set aside. Each batch with set-aside pages
logs `[ocr] auto-pdf-scan set-aside` with the counts; `declined` is the part of `table` never read.

A document can reach this route twice in one run: the later extract-markdown pass that escalates it reads its scan
pages again. Each page's outcome (the kept read, or why it was set aside or declined) is stored under the run's
artifact root, keyed by organization, document, reader, page and the SHA-256 of the exact PNG, and the later pass
reuses it instead of a second read (`[ocr] auto-pdf-scan reused`). A record is reused only when every one of those
matches, never by its image digest alone. A reused kept page makes the same per-run page charge as a fresh read, so it
is charged once. `DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE=off` turns this off.

`DOCSLURP_AUTO_IMAGE_PAGE_READER=on` separately opts uploaded images into the Auto scan reader.
It requires VM OCR and `DOCSLURP_OCR_PAGE_READER=all`. For both images and PDF scans,
`autoScanPageImageReaderProvider()` selects the dedicated `autoScanPageImageReader` when registered
and falls back to the general `pageImageReader` otherwise. With either provider, the Auto image read
shares the frame’s OCR charge and adds no Rich charge. The run’s [OCR billing rule](#rollout-and-rollback-of-the-ocr-page-class)
still applies.

The OCR VM reads each frame first. Only its checked
PNG for that frame goes to the reader, including for WebP and multi-frame TIFF. A boundary that supports `readerPng` fits this copy before releasing the decoded frame.
It checks the encoded bytes and can reduce the long edge twice, keeping at least 1,200 pixels when shrinking for bytes.
The OCR lines, frame dimensions and visual-index rendition retain their original coordinates.
For a single-frame upload from an older boundary whose PNG exceeds the reader’s byte limit, the worker asks the OCR VM for one smaller render. It skips this retry if the target long edge would fall below 1,200 pixels or a reader with an active warm policy is not ready. Oversized frames alone do not start a reader under that policy. This uses an
extra VM pass and keeps the same reader limits and single OCR page charge. An unavailable reader,
a frame that still exceeds the limits or an unusable answer leaves the original OCR in place. The organization list, warm threshold,
privacy and region policies, and reader budgets apply as for PDF scans. This option never enables hosted escalation.

`DOCSLURP_AUTO_IMAGE_RENDER_FIRST=on` (off by default) skips the recogniser for images the reader reads. It needs
`DOCSLURP_AUTO_IMAGE_PAGE_READER=on` and an OCR provider that declares `supportsRenderOnly`. While the reader is
serving and its budgets have room, the OCR VM only decodes the upload and returns its bounded PNG, the same one a full
read returns, and the reader reads it. A reader’s accepted text is published and charged as one OCR page. Everything
else takes the ordinary path above in a second VM pass: a failed render, a file with more than one frame, a blank image
and a page the reader misses, declines, answers unusably or gives up on. The reader is not asked again for a page it
missed. A render holds no text, so it is never published, charged or stored for a retry. The worker asks the VM to
fit the reader copy during rendering. If a host ignores the hint, the worker checks the returned PNG and can retry
an over-budget image at a smaller size while preserving the 1,200-pixel small-print floor. While no reader is serving, images are read by the recogniser
first, so a lone upload never pays for both passes because the reader is cold. Each attempt logs
`[ocr] reader-first document=… result=read|fallback` with the reason and duration.

To keep the reader’s HTML tables alongside headings and LaTeX, set `DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES=reader`
(shared with PDF scans). The default `ocr` keeps the recogniser’s text on table pages for the separate table
region route. Only single-frame PNG and JPEG support that route. Their table evidence includes ruling counts
from the OCR VM as well as rows of figures. Each frame still counts as one OCR page.

A deployment can give OCR'd pages a second read by a page image reader: an extractor plugin's `pageImageReader`
provider ([Extractor plugins](extractor-plugins.md#page-image-reader-pageimagereader)) that reads the PNGs the OCR
boundary wrote, inside its own isolated VM, and returns Markdown per page. It runs after the recogniser's read and
before hosted escalation.

`DOCSLURP_OCR_PAGE_READER` chooses what it reads:

- `off` (the default, also when unset): nothing changes.
- `escalation`: the pages escalation would read (degraded, low-confidence, Arabic or Devanagari, unsupported script).
  The boundary keeps their PNGs even when hosted escalation is off.
- `all`: every page the boundary read. The boundary keeps a PNG of every frame it found text or text regions on; blank
  frames have nothing to read.
- A tier word, `fastest`, `balanced` or `smart`: the reviewed OCR route options (`OCR_ROUTE_OPTIONS` and `selectOcrRoute`
  in `packages/shared/src/tier-options.ts`) pick the mode. `fastest` is the recogniser alone (`off`). `smart` ranks the
  measured readers by their composite on the page-OCR tier benchmark: the registered reader's own `evalScore` against the
  hosted escalation reader's recorded score (when escalation is on); the page reader, if it scores higher, reads every
  page (`all`), else `off`. `balanced` sends the pages escalation would read to a measured page reader (`escalation`),
  else `off`. A reader without `evalScore` is never chosen by a tier. Hosted escalation remains the fallback for every
  page the reader does not return.

A page the reader returns Markdown for takes that text (reader `page-reader:<provider id>`) and leaves hosted escalation.
A page it fails, answers empty, or never reaches keeps the recogniser's text and stays an escalation candidate, so the
hosted reader handles it exactly as it would without a page reader. A page whose read dropped part of it also keeps the
recogniser's text: when the recogniser read 50 or more words at a mean confidence of 0.9 or higher and the reader's text
holds under 88% of them (in any order, wrapping or markup; scripts written without spaces count by character), the
read is refused and logged (`kept=recogniser reason=reader-dropped-words`). Markdown tables in a read are rebuilt in the parser
VM, as for escalation reads.

Privacy modes: a `local-only` or `strict-privacy` project's pages go to the reader only when its provider declares an
operator-registered private route (`privateRoute`, [extractor plugins](extractor-plugins.md)) that resolves as private;
otherwise the project skips the reader, before any reader VM is started, and its pages keep the recogniser's text and
stay escalation candidates (the hosted escalation reader applies its own privacy check). A run whose pipeline cannot be
read is treated as restricted.

What fails closed:

- An unknown `DOCSLURP_OCR_PAGE_READER` or `DOCSLURP_OCR_PAGE_READER_MAX_PAGES` stops the worker at start.
- With the reader on, the worker refuses to start without a registered provider, when the provider's
  `assertConfigured()` throws, or when `DOCSLURP_OCR_MODE` is not `vm` or `local` (no boundary PNGs to read).
- A job is sent only under an explicit tenant scope, the run's organization and run. A run without an organization is
  skipped and logged; the provider is never called without a scope.
- The host re-checks every PNG by signature and IHDR size against the frame the boundary read and the provider's byte
  cap. It never decodes pixels. A PNG that fails is not sent.
- Each page gets an opaque key, never a document id. The response is validated strictly: known keys, at most one result
  per key, a known status and failure reason, Markdown within the provider's byte cap, token counts as non-negative
  integers. A malformed response rejects the whole job, logged to telemetry only.
- A job that throws, whether refused or failed to run, never fails a page or a document, and the read never moves to
  the worker host or a weaker boundary: its pages keep the recogniser's text and fall through to hosted escalation.

Isolation: a provider meets the same requirements as every VM provider
([Isolation requirements](extractor-plugins.md#isolation-requirements)). Pages are read in a VM bound to one
organization for that VM's whole life (it may serve several jobs of that organization, never another's), with no network beyond the job's own connection, no credentials, no cloud metadata
access and bounded output that the host validates.

Reader usage bills 0 credits, so the run cost cap does not bound it: `DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS`
(default 2000, 0 to 10000000; 0 sends nothing) caps the provider cost one organization's reader jobs may commit per UTC
day, across every worker. Each job is admitted against a shared ledger before it is sent: under the organization's
advisory lock, the day's settled cost plus the reservations of unsettled jobs plus this job's reservation (the provider's
optional `estimateJobCostCents`) must stay within the cap, or the job's pages keep the recogniser read. A completed job
settles its reservation with the cost it recorded; a job that throws (a lease that failed while booting, an abort) settles
at no less than its reservation, since it may have run a VM it could not report; a job that never settles (a crashed
worker) keeps its reservation for the day. The one exception is a capacity give-way: a rejection with job-level reason
`capacity` that also sets `pageReaderNoCompute: true`, carries no usage, is not an input refusal and was not aborted
asserts that no compute ran for the job, so its ticket is released (settled at 0, only if it is still that
organization's own unsettled, cost-free ticket, and at most 200 times per organization per UTC day in one worker;
otherwise it settles at the reservation). After a job-level `capacity` failure (other than a warm-start `requireReady`
miss) the document's remaining pages in this worker's run state go to the fallback without another reader job
(`reader-capacity` in the summary), so one document cannot set off a give-way per page batch. A ledger that cannot answer, or whose organization lock is not free within
10 s, sends nothing. A tier word never picks a reader scoring at or under the recogniser alone, and treats a hosted
escalation model other than the measured one as unmeasured. Token counts over 100,000 per page are rejected, control characters are stripped from returned Markdown,
and any error inside the reader path is logged and leaves the pages with their reads (only an abort propagates).

Budget and cost: `DOCSLURP_OCR_PAGE_READER_MAX_PAGES` (default 2000, 0 to 20000) bounds the pages a document sends,
counted across its OCR batches in one activity. Jobs carry at most the provider's `maxPagesPerJob` pages; the run's
cost cap is checked before each job. Each job logs
`[ai-usage] ocr-page-reader model=<model> input_tokens=<n> output_tokens=<n>`, and once per document
`[ocr] page-reader document=... attempted=... replaced=... failed={...} skipped={...}`.

## Vision page reader

The same page image reader can also read vision-extract's plain page transcription, the pages a hosted vision model
would otherwise transcribe (`DOCSLURP_VISION_PAGE_READER`, off by default). It is a deployment setting: it applies to
every eligible run, whatever vision model a project configured.

- `all` sends them to the reader. A tier word (`fastest`, `balanced`, `smart`) is resolved by `selectVisionTranscriptionRoute`
  (`packages/shared/src/tier-options.ts`) against the reader's `evalScore` and the best measured hosted page-ocr option:
  `fastest` picks a measured reader, `balanced` one within 0.02 of the best hosted composite, `smart` only one at or above
  it. A tier excludes an unmeasured reader and one scoring at or under the OCR recogniser alone. With the flag on, the
  worker refuses to start without a ready provider that implements `estimateJobCostCents`.
- An extractor plugin may register a separate `visionPageImageReader` for an operator canary. When both reader slots
  are populated, the standard reader's measured score determines tier eligibility. Eligible vision pages use the
  canary reader and all OCR stages continue to use the standard reader. A vision-only registration without a standard
  reader uses its own score for tier eligibility. Both slots require the same provider validation and pool registration.
- Only plain transcription is sent: a transcription prompt template, no output schema, no task prompt, on a PDF page the
  renderer wrote as PNG, in a `standard` privacy project whose configured vision route is hosted (not a local model such
  as `local-cli` or a loopback vLLM or Ollama server, and not an operator-private model), in the legacy whole-document read
  of a document with page triage. Schema and task-prompt reads, pages triage routed as `chart-or-figure` or `image-heavy`,
  drawn-content and table-rescue pages, page-router groups and cascade legs, raster uploads, documents without triage,
  `local-only` and `strict-privacy` projects keep the hosted route. A run without an organization sends nothing. So does
  a cost-capped run (`maxCostCents`), which reads one page per admission on the hosted route, and a run whose ladder
  forbids vision (Text Extraction, or quality `fast`): no reader stands in for a vision read such a run never makes.
- The reader must declare where it processes pages (`hostCountry`) and the country of the company that operates its VMs
  by ownership and jurisdiction (`operatorCountry`), both ISO 3166-1 alpha-2, and the organization's provider-region
  policy must admit both: China (`CN`, `HK`, `MO`) needs `allowChinaProviders`, and a reader missing either is never used
  for vision transcription. Planning runs without the run's provider-policy scope, so a reader that needs
  `allowChinaProviders` is not held back at planning (stricter, never looser, than the read).
- Planning holds back from one-page task fan-out at most the document's remaining reader page budget, and nothing when
  the organization's daily reader cap has no headroom or its ledger cannot answer; every other page still fans out. The run reads them in jobs
  of at most `maxPagesPerJob`, two in flight per document, each rendered at the provider's `maxLongEdgePx`, one run of one
  organization per job, with the same PNG checks (signature, byte cap, header size within the long edge and 40 million
  pixels, never decoded), response validation and organization daily cost cap
  (`DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS`, one ledger for both readers). `DOCSLURP_OCR_PAGE_READER_MAX_PAGES`
  bounds the pages a document sends in one activity; nothing past it is rendered at the reader's size, no further batch
  starts once a budget, a cap or the ledger stopped one, and pages a stop left unsent return to the budget. Every job
  reserves the provider's cost estimate: an estimate that is missing, 0 or not finite sends nothing. When one batch's
  render or download fails, the other batch is aborted and the error is raised once both have stopped. The budget is
  kept per activity: a retried activity can send a document's pages again, bounded by the organization's daily cap.
- A page the reader does not return (a failed, refused or timed-out job, a failed page, empty or invalid Markdown, a
  refused image, the budget or a cap) goes to the run's hosted vision route as it would without the reader. That route is
  the run's own configured model, never one the system picks as a fallback. A render or download error propagates as it
  would on the hosted route; only reader errors fall back.
- Usage: `[ai-usage] vision-page-reader model=<model> input_tokens=<n> output_tokens=<n>` per job, provider cost on the
  ledger at 0 credits; each page read is one Vision page, charged once per run.
- The reader's Markdown passes through vision-extract's own post-processing: HTML tables are rebuilt in the parser VM and
  `$...$` / `$$...$$` math is kept, the conventions the hosted transcription prompts ask for.

## Math page reader

Pages that evidence routing reads only because their math encodings say a read recovers formulas the text layer lost
(`ocr-authorized:encoding-math-unreadable`: raster strips, glyph outlines, Type 3 bitmap fonts, unmapped math glyphs, or
dense formulas the text layer flattened; see [Doppler page facts](doppler-page-facts.md#math-and-table-encodings)) can go
to a dedicated reader before the run's hosted vision route (`DOCSLURP_MATH_PAGE_READER`, off by default). A formula
specialist reads these pages to LaTeX for a fraction of a general vision model's cost.

- `warm` marks every math job `requireReady`: the reader takes it only on a VM it already has serving, and never starts
  or waits for one for math pages alone. A document has few math reads (its encoding-read cap), too few to repay a
  GPU cold start, so this mode lets them ride a reader other routes keep warm and sends them hosted otherwise. With a
  reader that implements `warm`, math pages never count toward its start threshold and never call `warm.start`: the
  route only asks `warm.status` whether the reader is ready now, and planning holds math pages back from fan-out only
  while it is. A reader without `warm` can answer the same question through its non-launching `isReady(scope)` probe;
  with neither, math jobs are still sent `requireReady` but no pages are held back for them. `on` leaves starts to the
  reader's own rules.

- An extractor plugin registers it as `mathPageImageReader`, with the same provider validation and pool registration as
  the other reader slots. Only one may be registered, and the general page reader is never used in its place. One reader
  object may fill several slots (one pool serving several routes), but two distinct readers with the same `id` are
  refused at registration, in any slots of any plugins. With the
  flag `warm` or `on` and no math reader registered (or one that is not ready, or does not implement `estimateJobCostCents`), the
  worker refuses to start. The host advertises the slot as `supportsMathPageImageReader`.
- `DOCSLURP_MATH_PAGE_READER_ORG_IDS` limits it to the listed organizations (comma-separated ids) while it is measured;
  unset, it serves every organization. A malformed id stops the worker even with the reader off.
- The run conditions are the [vision page reader](#vision-page-reader)'s: plain transcription, a `standard` privacy
  project, no cost cap, an organization scope, a hosted configured vision route, and a provider-region policy that
  admits the reader's declared host and operator countries. Only the legacy whole-document read of a PDF with page
  triage uses it; drawn-content, figure and table-reader pages, page-router groups and page tasks keep the hosted route.
- Before anything is rendered or sent, each page is admitted against the document's durable `encoding-read` budget
  (`encodingReadPageCap` distinct pages per document and run, counted in the vision attempt ledger), the budget the
  hosted reads of those pages draw on. Reads by either route together never pass the cap, across activity retries,
  worker restarts and re-routed facts that nominate other pages; a page the run already admitted is read again on a
  retry, and a page past the cap is not sent (its hosted read meets the same refusal). The readers' per-document page
  budget and organization daily cost cap apply as well. Planning holds these pages back from fan-out, before the vision
  reader's, so they are read in batched jobs.
- A page the reader does not return goes to the hosted vision route under its `encoding-read` budget, as without it: its
  reader admission is handed back first (it leaves the page's attempt count and the organization's uncharged count), so
  the hosted read keeps its whole page bound, in the same call and on every activity retry. Only a page the reader read
  keeps its admission, which counts it toward the document's distinct-page cap.
  Provider cost is recorded at 0 credits under `math-page-reader`, and each page it read is charged one Rich page, as a
  hosted read of that page would be.

Encoding reads happen only with `DOCSLURP_DOPPLER_PAGE_FACTS=use` and `DOCSLURP_ENCODING_FACTS_ROUTING` on; with routing
off, no page is a math read and the reader receives nothing.

## Warm start

A reader VM can take many minutes to boot. When the registered reader implements the optional `warm` capability
([Extractor plugins](extractor-plugins.md#page-image-reader-pageimagereader)), neither reader route ever waits for it:

- Each run counts its reader-eligible pages per worker process (the provider leases VMs per process). OCR counts only
  frames that pass the reader’s image checks, up to the document’s remaining reader page budget.
  Vision extraction counts plain-transcription pages. Until the count reaches the threshold
  (`DOCSLURP_PAGE_READER_WARM_MIN_PAGES`), the run never starts a reader and its pages take their other route: the
  hosted vision route, or the recogniser's text and hosted escalation. With page fan-out, planning holds back only a
  document with at least the threshold of reader pages (so the activity that reads it, in whatever worker, reaches the
  same threshold); smaller documents fan out to the hosted route. Planning never starts a reader itself.
- At the threshold the host reserves the provider's start-up estimate (`estimateJobCostCents(0)`, which must be positive)
  against the organization's daily reader cap, then calls `warm.start` and returns at once. A start the cap does not admit
  is not made. While the reader boots, vision-extract reads the document's held-back pages on the hosted route in chunks
  of four on four lanes (eight pages in flight), checking readiness before each chunk; OCR pages keep the recogniser read and stay escalation
  candidates. Pages read that way stay read.
- Once `warm.status` reports `ready`, the remaining pages go to the reader in jobs marked `requireReady`: a VM that went
  away in between fails the job at once and its pages take their other route. Nothing waits on a boot, and a failed,
  refused or slow start never delays or fails a page.
- `warm.status` is checked before the threshold: a provider whose warm VMs serve every run and organization reports
  `ready` for any run while one has room, so a run below the threshold uses an already-warm reader at once. The
  threshold only decides when a run starts a new reader.
- A run starts at most three readers per worker process, and a second only after an earlier one read pages; at most
  three starts the provider refuses. The start-up reservation stands until the reader answers one of the run's jobs (the
  provider records a warmed reader's boot on the first job it serves). A reader that goes away without serving the run
  (its boot failed, it idled out, or its worker is shutting down) settles the reservation at the VM time the provider
  reports for it (`unusedCostCents` on `warm.status`, given only once final, after the reader stopped billing), never
  above the reservation: on any status poll that carries it, and in `settlePageReaderWarmReservations`, which the worker
  host runs periodically and at shutdown after activities drain. Without a reported cost the reservation stands for the
  day (fail closed), so a reader started
  for nothing still counts against the organization's cap. A start the provider reports `refused` (its caps; nothing
  started) gives the reservation back. Wasted boots are visible in the provider's own telemetry and in the cap, not as
  usage events.
- Warm state is kept per run and provider (`provider.id`): in a run that uses two readers, each counts its own demand,
  launches and start-up reservation, and a job one provider answers never gives back another provider's reservation
  while that reader boots. A provider registered for several routes (one id) keeps one state for the run, as it keeps one
  pool of readers.
- Telemetry per run and process: `warm-start` (demand, threshold, reservation), `warm-ready` (`bootSeconds`,
  `bootCostCents`), `warm-failed` or `warm-refused`, and after each document a cumulative `warm-summary` line with
  `readerPages`, `hostedPages`, `hostedWhileWarming`, `hostedBelowThreshold`, `hostedUnavailable` and `provider`, under
  the `[vision-extract] page-reader`, `[vision-extract] math-page-reader` or `[ocr] page-reader` tag.

`DOCSLURP_PAGE_READER_WARM_MIN_PAGES` unset uses the provider's `warm.minPages` (its own cost model: start-up and idle
cost against the per-page saving over the hosted route), else 500. `off` sends jobs as before, waiting for whatever
start-up the provider needs. A reader without `warm` is unaffected.

## Billing and usage

Runs on flat per-option pricing ([option-page-pricing.md](../billing/option-page-pricing.md), every new run once the fleet
supports it) bill every page at their option's class whatever reads it: the reads below keep their metrics and ids, but each
is priced at the option class, with no output-token units and no extra charge for an escalation. The rules below describe
runs on per-read pricing (started earlier, or with `DOCSLURP_OPTION_PAGE_PRICING=off`).

- OCR reads bill as OCR pages (page class `ocr`, `ingest-page-ocr`): one flat OCR page per page and run, however long
  its text. Pages a vision model reads bill as Vision pages (`rich`), pages left to their text layer as Text pages (`fast`).
  OCR reads are those of the OCR route: the engine (`page-ocr`, `pdf-ocr`, the native engine's `ocr-native-pdf`), the
  page reader (`ocr-page-reader`) and `hosted` mode (`hosted-ocr`). A vision model's read of a page bills Vision.
- An uploaded image: every frame the engine read is one Scan page read, metric `page-ocr`, with or without text in it
  (owner decision, 2026-11-05). The VM costs the same for a blank frame.
- A scanned PDF page: one Scan page read only when the read found words.
- Each charge is keyed by run, document and page, so a retry or a second reader does not charge it twice.
- A TIFF's frames are its pages: the frames read become `documents.page_count`. A TIFF with more than 64 frames (the
  job's frame cap) is refused before anything is charged, with the public error `imageTooManyFrames`.
- Each job records one compute event (`ocr-compute`) with the boundary's measured CPU, peak RSS and wall time. A VM
  provider's own cost arrives separately, at provider cost. Remote usage outside a stage context has no usage ledger:
  it is logged as `[usage-unrecorded]` and counted on `docslurp.usage.unrecorded`, never dropped silently.
- Escalation reads are recorded as `ocr-escalation`, and `hosted` mode reads as `hosted-ocr`, each with the provider's
  actual input and output tokens. An escalation is a vision model's read: it upgrades the page from Scan to Vision (the
  page's first Vision charge is the Vision price minus its Scan charge, so the page pays Vision once), in every quality
  that runs it. An escalated page bills at most one Vision page, whatever the output length (escalation output tokens
  add no Vision pages), and an escalation that returned no text charges nothing more (the page stays Scan); its usage
  is still recorded.
- Escalation readers, tried in order: GLM 5.3 Flash on OpenRouter, restricted to Wafer's US endpoint and only when it
  is listed at or under the request's price ceiling (`max_price`), then Qwen4 35B A3B on DeepInfra (US-hosted), read with
  thinking off.
  Both send pages only to US-hosted endpoints. Each is checked on its own before it is
  used; when no host can serve a reader under its ceiling, the next one is tried, and with none left the page keeps its
  OCR read (recorded as skipped). `DOCSLURP_OCR_ESCALATION_MODEL` names a single reader instead.
- Before each new escalation read the balance must cover the page's upgrade from Scan to Vision plus the activity's
  buffered charges. The check is read-only: an unfunded organization skips the escalation (the page keeps its OCR read)
  and the run goes on, unpaused. Without a store, a user or an organization to check, the escalation is skipped too. A
  check that cannot decide is retried with the activity.
- The database settles a page's read charges (migration 0185, `settle_page_read_charge`), whichever activity, worker or
  release recorded them: an OCR charge for a page the run already charged Rich is not inserted, and a page's first Rich
  unit is inserted at its price minus the run's OCR charge for that page. Each charge locks its run's row first (the
  same row the run spend trigger updates), so settlements of one run serialize without a lock per page.
- Pages that wanted a second read but kept their first OCR read are recorded per document with the reason: the
  per-document cap (its page budget, `DOCSLURP_OCR_ESCALATION_MAX_PAGES`, or its attempt budget,
  `DOCSLURP_OCR_ESCALATION_MAX_ATTEMPTS`, retries included), the balance, the run cost cap, or the second-read model's
  price check. The ingest report turns them into `ocr-escalation-cap` and `ocr-escalation-skipped`.

### Rollout and rollback of the OCR page class

A worker pins each new run to the OCR page class (`run:page-billing-ocr`) only when every live worker advertises
`billing.ocr-page-class` in the capability registry (a worker advertises it once migration 0185's trigger exists) and
`DOCSLURP_OCR_PAGE_CLASS` is not `off`. Otherwise the run bills OCR reads as Rich, as before. Runs started by an earlier
release keep its rule.

- Deploy order: apply migrations, roll every worker and confirm no older worker still polls (the fleet view lists each
  worker's capabilities), then deploy the API. New runs use the class from the first run started after the last older
  worker leaves.
- Backstop: Fast charges carry `pageRules: 2`, and the database refuses (SQLSTATE `DS001`) a Fast charge without it for
  a run that has OCR charges, so an older worker cannot bill a run's OCR pages Fast as well. Its message names the run
  for operators; raw database errors stay in logs and traces.
- Rollback of workers to a release before the class: set `DOCSLURP_OCR_PAGE_CLASS=off` on the current workers so new runs
  stop using the class, let the runs pinned to it finish, then turn the backstop off
  (`ALTER DATABASE <db> SET docslurp.page_rules_guard = 'off'`, effective for new connections) and roll back. Turn it
  back on (`ALTER DATABASE <db> RESET docslurp.page_rules_guard`) once current workers run again. Each document stage records the pages escalated and the pages
  capped (`stats.ocrEscalation`), and the ingest report recommends reading the capped pages with a vision model
  (`ocr-escalation-cap`).
- Page reader jobs are recorded as `ocr-page-reader` at provider cost, billing 0 credits (`providerCostCents`), also
  when the job failed. The host sets the metric, model and tenant scope of each event; a provider cannot record a
  billable charge. A page the reader replaced is one Scan page, charged once per run like the recogniser's read of it.
- Quotes count a TIFF's frames as its pages, up to 64.

### Rollout and rollback of the per-document Fast charge

A worker pins a new run to the per-document Fast rule (`run:page-billing-fast-document`) only on the run's first start,
only when every live worker advertises `billing.fast-per-document` (a worker advertises it once migration
20261126T0327's backstop exists) and `DOCSLURP_FAST_PER_DOCUMENT` is not `off`. Such a run charges each document's Fast
pages when the document completes (`fast:<run>:<document>`); every other run keeps the one run-wide charge at
completion (`fast:<run>`) until it ends. No run is billed under both.

- Deploy order: the migration (a no-op until a per-document charge exists), every worker, then the API. Runs started
  before the last older worker leaves keep the run-wide rule.
- Backstop: Fast charges carry `pageRules: 3`, and the database refuses (`DS001`) a Fast charge below 3 for a run that
  has per-document Fast charges, so an older worker cannot bill those documents again at completion.
- Rollback of workers to a release before the rule: set `DOCSLURP_FAST_PER_DOCUMENT=off` on the current workers, let
  the runs pinned to it finish, then follow the OCR class steps above (the same `docslurp.page_rules_guard` switch).

## Host phases outside OCR

OCR adds no host parsing in `vm` mode: the worker hands the stored file's path to the provider and reads back only the
bounded result and PNGs. PDF handling outside OCR is unchanged and still runs on the worker host:

- `pdfinfo` for page count and metadata;
- page renders (`pdftoppm`) and the page probes and text-layer checks that decide which pages need OCR or vision;
- the other host reads listed in [Extractor plugins](extractor-plugins.md#host-side-pdf-parsing-that-remains).

Those commands run under the parser sandbox. In `local` mode the CLI itself, including its own `pdftoppm` render of a
PDF job, also runs under the parser sandbox on the worker host.

Two checks that used OCR are off until they are re-tuned for the PP-OCR recogniser: the page router's OCR-layer
agreement probe ([Page router](../page-router.md)) and the text-layer OCR cross-check ([Text-layer
quality](../page-text-layer-quality.md)). Pages they would have checked stay unverified.

## Tesseract

PP-OCR above is the only OCR DocSlurp runs. Tesseract still appears in three different forms, and they are not the
same thing:

**1. Tesseract binaries, packages and language data: removed.** No worker image installs a `tesseract` or Leptonica
package, binary, shared library (`libtesseract*`, `liblept*`) or `*.traineddata`; `/usr/share/tesseract-ocr` and
`/usr/share/tessdata` do not exist. Checked by `worker/src/__tests__/no-tesseract.test.ts` (Dockerfiles) and by
inspecting a built `worker/Dockerfile.lean` image (`dpkg -l`, `find` for the libraries, data and `tesseract` on `PATH`).
The mixed-PDF evaluation harness uses the PP-OCR CLI. This covers DocSlurp's images only: a developer machine may have
Tesseract installed by its own package manager (on Arch, `libmupdf` depends on it).

**2. Tesseract statically linked into native addons: removed.** Until 2026-11-05 two npm addons compiled Tesseract 5
and Leptonica in (`@kreuzberg/node` 4.10.2, which also carried a PaddleOCR backend, and `@llamaindex/liteparse`
2.17.0); no OCR-free build existed, so both extractors were removed and their formats moved (see
[Extractors per format](../extraction-feature-matrix.md#extractors-per-format)). `scripts/scan-ocr-engines.mjs` checks that nothing replaces them. It
finds every ELF and WebAssembly object under the given paths by its magic bytes and reads it directly:

- linkage: `DT_NEEDED` entries naming `libtesseract`, `liblept` or a Paddle library;
- symbols: every name in `.dynsym` and `.symtab` (wasm: imports, exports and the name section);
- banners: version strings and embedded language data in `.rodata`, `.comment` and data sections (`tesseract 5.`,
  `Leptonica-1.`, `.traineddata`).

Each object is `hit`, `clean` (its symbol table was present and searched) or `unverified` (stripped or unparseable). A
stripped object without evidence is not proof of absence, so it is never reported clean: corroborate it from its
package (the owning Debian package's dependencies, the crate or npm package's build features) and record that. Against
the retired addons the scanner reports both: the stripped Kreuzberg build through `.dynsym` and an embedded
`tesseract 5.5` banner, LiteParse through 5,244 `.symtab` symbols. `worker/src/__tests__/no-tesseract.test.ts` runs it
over the installed project and fails on any hit, and proves detection on a stripped system binary with a patched-in
banner. Run it over a built image too:

```sh
docker run --rm -u 0 -v "$PWD/scripts/scan-ocr-engines.mjs:/scan.mjs:ro" --entrypoint node <image> /scan.mjs /
```

Pinned model files can be exempted by digest (`--allow-sha256-file worker/ocr-models.json`), never by name; the ONNX
models are not ELF or wasm objects, so the default scan does not need it. A deployment that adds native extensions to
its image (a provider plugin, an optional engine) scans that final image the same way.

**3. A pure-Python wrapper with no binary: `unstructured-pytesseract`.** It stays in the Python lock because
`unstructured[pdf]` requires it. Its wheel (`unstructured.pytesseract-0.3.15-py3-none-any.whl`, sha256 `a3f505c5…13d1`,
pinned by hash) is two Python files that shell out to a `tesseract` binary on `PATH`; it ships no binary, library or
language data, and no image has the binary (case 1). DocSlurp calls unstructured only through
`worker/scripts/unstructured_partition.py`, whose only strategy is `fast` (the PDF's own text layer). The lean image does
not install unstructured at all; it comes with the `unstructured` vendor bundle. Removing the pin would mean dropping the
`[pdf]` extra unstructured needs.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DOCSLURP_OCR_MODE` | `vm` under `DOCSLURP_PROFILE=service`, else `off` | `vm`, `local`, `hosted` or `off`. |
| `DOCSLURP_PROFILE` | unset | `service`, `selfhost` or `dev` (deprecated: `DOCSLURP_SERVICE_PROFILE` `service` / `self-hosted`). `local` needs `selfhost`. `DOCSLURP_DISABLE=ocr` turns OCR off. |
| `DOCSLURP_OCR_PYTHON` | `/opt/docslurp/ocr-venv/bin/python3` | OCR venv interpreter (`local`). |
| `DOCSLURP_OCR_MODEL_DIR` | `/opt/docslurp/ocr-models` | Directory holding the pinned models (`local`). |
| `DOCSLURP_OCR_ESCALATION` | off | `on` to enable escalation reads. |
| `DOCSLURP_OCR_ESCALATION_MODEL` | unset: `llm://openrouter/z-ai/glm-5.3-flash`, then `llm://deepinfra/Qwen/Qwen4-35B-A3B` | Hosted reader for escalation and `hosted` mode. |
| `DOCSLURP_OCR_ESCALATION_MAX_PAGES` | `25` | Hosted reads per document. |
| `DOCSLURP_OCR_ESCALATION_MAX_ATTEMPTS` | pages + a fifth (`30`) | Hosted requests per document, every page and retry included, counted in the durable vision attempt ledger. |
| `DOCSLURP_OCR_PAGE_READER` | `off` | `escalation` or `all` to read pages with the page image reader plugin first, or a tier word (`fastest`, `balanced`, `smart`) resolved by the OCR route options (see [Page reader](#page-reader)). |
| `DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS` | `2000` | Reader provider cost one organization may commit per UTC day, across workers (0 to 10000000; 0 sends nothing). |
| `DOCSLURP_OCR_PAGE_READER_MAX_PAGES` | `2000` | Most pages one document sends to the page reader (0 to 20000). |
| `DOCSLURP_PAGE_READER_WARM_MIN_PAGES` | provider's `warm.minPages`, else `500` | Reader pages a run needs in one worker before a reader with `warm` is started; pages go to it only once ready (1 to 1000000, or `off` to wait for the reader as before; see [Warm start](#warm-start)). |
| `DOCSLURP_VISION_PAGE_READER` | `off` | `all` to read vision-extract's plain page transcription with the page image reader plugin, or a tier word (`fastest`, `balanced`, `smart`); see [Vision page reader](#vision-page-reader). |
| `DOCSLURP_MATH_PAGE_READER` | `off` | `warm` (only a reader already serving) or `on` to read math encoding reads with the registered `mathPageImageReader` before the hosted vision route; see [Math page reader](#math-page-reader). |
| `DOCSLURP_MATH_PAGE_READER_ORG_IDS` | unset (every organization) | Comma-separated organization ids the math page reader serves while it is measured. |
| `DOCSLURP_OCR_MAX_ATTEMPTS` | `3` | Recogniser attempts per page under `auto` (1 to 7). |
| `DOCSLURP_OCR_LANGUAGE` | `auto` | Default language for projects left on `auto`. |
| `DOCSLURP_OCR_MAX_LONG_EDGE` | `2000` | Long-edge cap in pixels (640 to 4000). Above 2000 is an explicit opt-in (see [Sizing](#sizing)). |
| `DOCSLURP_OCR_MAX_CONCURRENT` | `1` | Concurrent OCR jobs per worker process. |
| `DOCSLURP_EXTRACT_IMAGE_CONCURRENCY` | unset | Single uploaded images one extract activity reads at once on slots of their own, 1 to 32 (see [Sizing](#sizing)). |
| `DOCSLURP_OCR_DOC_PARALLEL` | `1` | OCR jobs (32-page batches) one scanned PDF keeps in flight at once, 1 to 16 (see [Sizing](#sizing)). |

`DOCSLURP_OCR=off` no longer exists; use `DOCSLURP_OCR_MODE=off`.

### OCR for raster formulas

Set `DOCSLURP_OCR_RASTER_MATH=on` to let the OCR option recover formula images beside native PDF text. The default is off. This requires encoding routing, VM OCR, `DOCSLURP_OCR_PAGE_READER=all`, and the same provider registered for Auto scans and math with the math reader enabled. The scan and math organization filters both apply. The general PDF scan route can remain off.

With `DOCSLURP_OCR_RASTER_MATH=queued` and Auto PDF scan reads enabled, OCR can queue equations through that same scan reader. This allows paid startup under scan admission even when the separate Vision math route is warm-only. Providers with explicit warm-up policies retain those policies. Image strips and dense flattened equations get first use of the document allowance. Additional equation candidates can use remaining slots. The same privacy, organization, spending and transcription checks apply.

A scanned page read by the line recogniser can lose every operator of a displayed equation, so its symbols give no clue. In queued mode the router also reads the transcript's line layout: several short lines with no prose word, only variables, digits and whatever operators survived, with repeated relations. Such a page becomes an equation candidate (signal `scan-equation-layout`) under the same per-document cap, admission and corroboration as any other candidate; tables, authored math and pages over the scan limit never qualify.

A run with a cost cap (`maxCostCents`) keeps the Auto readers: the scan and image reader, the OCR-layer rescan (it sends its pages through the scan reader's gate) and the queued equation read. Each page they read bills the same flat page charge as the recogniser's read of it, once per run and page, including the speed boost when the run has one. Hosted Vision readers still refuse capped runs.

Before a reader is sent pages, the worker counts how many the cap still pays for: the cap, less the run's spend, less the charges of reader pages already in flight, divided by the charge of the next page. Pages beyond that count are not sent. They keep the recogniser's text, take none of the document's equation allowance, start no reader and render nothing, and they are logged as `cost-cap` skips, not as failures. When the cap or the spend is not a readable number, no page is funded.

- **Within one worker process** the count is exact: pages in flight are held until each settles, so the batches of one document and the documents of one run never spend the same headroom, and the readers never take the run past its cap.
- **Across worker processes** it is best-effort. A worker sees the spend other workers committed as of its own last checkpoint and none of their pages in flight, so shards of one run on different workers can together pass the cap by the pages each sent before its next checkpoint. The run's ordinary cap check then stops further paid work.

Set `DOCSLURP_AUTO_READER_COST_CAPPED_RUNS=off` to give capped runs the recogniser alone. The worker refuses to start on any value other than `on` or `off`.

To see where equations are lost, count the `[auto-math]` log lines separately: `detect` (pages with equation evidence, by source, how many were sent and whether a reader was eligible), `read` (dispatched, admitted, accepted, rejected by corroboration, failed, `costCapped` for pages a cost cap did not fund, formulas kept) and `scan-reader` (scan pages the reader delivered with LaTeX). The same counts are in the `pages.escalation` metric under route `ocr-raster-math` and outcome `latex` of route `ocr-page-reader`.

Only standard-privacy, plain transcription runs pinned to the flat OCR price without share caps qualify. A run with a cost cap qualifies under the rule above. In warm-only mode reads use a ready instance under the encoding page limit and reader budgets. A formula read takes precedence over a table repair inferred from native text. Only explicit formulas from a transcription that agrees with the native prose are appended at page end. A missed read keeps the original page without a hosted retry.
