# Page routing on evidence about the page

A PDF page is read by a vision/OCR model, and bills Rich, only when facts about the page say its content is not in its
text layer. No keyword, substring, filename or ASCII-class rule authorizes or vetoes a read. Text routes (`table-heavy`,
`form`, `formula-heavy`, `code-heavy`) still label pages for the ingest report; a page is `table-heavy` when a table has
5 or more rows or tables cover 40 % of it ([page-layout-facts.md](page-layout-facts.md)).

Rule: `decidePageRaster` in `packages/shared/src/page-raster-routing.ts`, thresholds in `PAGE_RASTER_ROUTING`. The worker
collects the facts (`worker/src/lib/page-image-evidence.ts`), classify-route applies the rule
(`buildEvidencePages`), render selection and vision selection both read its decision, billing reads the usage ledger, and
the offline estimator mirrors the thresholds from the estimate card (`packages/estimate/src/probe/pdf.rs`).

## Facts, per page

- **Native words** from the PDF's own text layer (`pdftotext`, shared with page facts), counted by Unicode script
  (`pageWordCount`: runs of two or more letters or digits in spaced scripts, two characters to the word in Han, Kana, Thai,
  Lao, Khmer, Myanmar). Pages past the page-facts range, or runs without page facts, fall back to the extractor's text.
- **Images** from `pdfimages -list` and `pdfinfo` page sizes: per image the object id, pixel size and placement ppi, so
  placed area is exact without decoding. An image is *significant* with a shorter side of 32 px and 2 % of the page.
- **Repeated images.** An image object drawn on at least 3 pages and on at least 20 % of the pages listed is page
  furniture (logo, letterhead, slide background) and leaves the scan evidence; a scan is a different image on every page.
  Inline images have no object identity and are never repeated. The listing covers pages 1 to min(pages, 1000), so
  repetition is judged over the document, not over the sparse pages alone.
- **Text-layer quality** (`assessTextLayer`, [page-text-layer-quality.md](page-text-layer-quality.md)). A PDF the
  sandboxed extractor read has no `pdftotext` layer on the host: its evidence comes from Doppler's page facts
  (`worker/src/lib/doppler-page-facts-evidence.ts`), and the quality check reads the extracted page text with its Markdown
  and HTML markup taken out. Only `garbled` is reported there, never for a page OCR or a model already read.
- **Facts must describe the file.** Facts that call a page sparse while the extraction holds 30 or more words *and* clearly
  more characters than the facts count (over 1.25 times, plus 20) are refused for the whole document (`words-disagree`).
  Words alone never refuse: facts count runs between spaces (`2026/27` is one word, so is a line of Japanese), the router
  counts by script. Where the facts count 1 to 29 words, the extracted text without markup and image alt text is counted by
  script too and the larger count holds. A page whose facts count no word has none.
- **Scan-like image coverage** (page facts only): the share of the page its significant, non-repeated images cover that
  are bilevel, fax-encoded, a stencil mask, or compress like ink on paper (0.15 bytes per pixel or less).
- **Drawn content:** a document with fewer than 3 native words per page whose bytes minus its embedded images are at least
  16 KiB per page, or a text-less page whose render OCRs to 10 or more words. This only nominates a page; vision-extract
  still skips it unless its render shows ink.

## Decision

1. Text layer `garbled`: read. `suspect`: read only if an OCR of the page disagrees; unchecked is reported, never charged.
2. Unknown words or an unknown image listing: not read (`evidence-unknown`); unknown is never zero.
3. 30 or more native words: a text page, Fast, unless its layout facts show a scan placed beside the text (a large,
   scan-like, non-furniture image with no native words over it): read. See [page-layout-facts.md](page-layout-facts.md).
4. Sparse pages: no words and a largest image of 25 % (or images totalling 35 %): a scan. 10 words or fewer (a stamp, a page
   number) and an image of 50 %: a scan. Fewer than 30 words and an image of 85 %, or scan-like images that together
   cover 50 % (running heads beside two scanned pages on a spread): a scan.
5. No words, no significant image, no drawn-content hint: **blank**, never rendered, never read. A page with a little real
   text and no scan-sized image is a native-text page, Fast. Minor images never make a scan.

The old rules disagreed about the same facts (full-page image 0.85 / 0.8 / 0.6 / 0.3; sparse 30 / 20 / 10 / 5 words; inset
0.02 vs 0.004; five word counters). The shared table is the only copy the worker and estimator use; the shadow router's
math and agreement thresholds derive from `TRUST_RULE`.

## What changed in behaviour

- A document label (`classifyTextAndFilename`) no longer gates reads (`visionAllowedForDocument(..., { evidenceRouting })`).
- Render selection pre-renders exactly the pages vision will read.
- Page boundaries must be known: with text that does not line up with the page count, no page labels are made and no
  boundaries are invented (`pageAlignedTexts` returns null).
- Without routing evidence, a document that has text keeps it; the characters-per-page density rule that read every page of
  a sparse document is retired for evidence runs.
- Per-run version: new runs pin `v3` (this routing) in `run:vision-routing-version`; the previous release's `v2` (keyword canary) is never read as this routing, and an old worker that sees `v3` routes the run as `v1`. `v1` stays only for runs already in
  flight and states without a pin; `VISION_ROUTING_V2` is gone, since a switch would only bring the keyword triggers back.

Not covered (decided with the owner): formula, chart and form pages are no longer read on their words; vector-chart evidence
(drawing density, ruled grids) is a follow-up that needs the native probe. A single full-page photo with a title is still read
(no text-over-image position evidence in the Poppler listing; repeated backgrounds are caught).

## Billing

Under flat per-option pricing ([option-page-pricing.md](billing/option-page-pricing.md)) a page bills its option's price
whatever reads it, so routing changes quality and cost, never the bill. On per-read pricing, a page bills Rich only when a vision/OCR model read it, recorded per page in the usage ledger
(`PipelineUsageEventLedger`, deterministic id per run, document and page). `recordPageBaseFee` bills every other page Fast,
per page: Rich reads outside `1..page_count` or repeated reads cannot cancel another page's Fast charge. The `scanned`
(`text_bytes = 0 and image_count > 0`) and image-file rules are gone. An uploaded image the extractor OCR'd records its
read on the ledger in extract-markdown, so it bills Rich through the same rule.

### Embedded raster regions on pages with native text

`DOCSLURP_MIXED_RASTER_REGIONS=on` enables a scoped read on the evidence-routing
path when the run allows the Vision rung without a ladder share cap, uses a
page-transcription prompt, and has no active page router. The flag defaults to
off. The classifier uses existing image placements and native word boxes to
nominate the largest substantial, document-like inset per page. It requires
native prose outside the inset, known empty word coverage inside it, and a
valid displayed CropBox. It nominates at most four regions per document.

The vision stage dispatches these as crops through existing isolated PDF
raster and image codec paths. The usual privacy, attempt, and spend gates
apply. A failed crop or refused read keeps the source page. Successful output
is appended to the existing canonical blocks, and the vision manifest records
the selected regions in top-left page points. Full-page reads still follow
their existing evidence. A page with no qualified inset adds no crop or read.

The crop path verifies the placement against source-bound page dimensions
before converting points to pixels. A crop's standalone HTML table goes to the
strict VM table reader. Only that reader's rebuilt markup preserves fully
spanned rows in final page assembly. Unsupported tables are kept as inert
text. Chart Markdown and ordinary model output keep their existing paths.
A retry after a parser infrastructure failure can repeat a guarded crop read
if the stage has yet to checkpoint.

### Facts-routed table regions

A table the page's route would drop is read on its own. `DOCSLURP_TABLE_REGION_READS` chooses the runs: `smartest`
(the default) reads them in Vision (formerly Smartest) only, `on` in Vision and OCR (formerly Auto; highest rung `ocr`), `off` in none. Every page bills
at its processing option's class whichever reader read it, so a region read changes cost, not the bill. Fast and Auto with
"Read scans" off read no page and so no region. A ladder share cap turns them off for the run, and
`DOCSLURP_TABLE_REGION_MAX_PAGES` (default 25) caps them per document. In Vision a table region page is read whole
by the table page reader instead ([model configuration](model-configuration.md#table-pages),
`DOCSLURP_SMARTEST_TABLE_VISION`), unless that is off or its per-document cap is spent; it is never read both ways.

Regions come from evidence the run already has (`worker/src/lib/table-region.ts`), never from decoding the file on the
host:

- **raster:** Doppler's page facts flag a lossless image shaped like a table (`raster-table-like`); the region is the
  largest inset image (under 85% of the page, no text-layer word inside it).
- **outlined:** the facts flag a table drawn as glyph outlines (`outlined-text-grid`); the region is the largest grid
  ruled both ways.
- **grid:** a grid ruled both ways that holds drawing clusters, on a page whose text layer holds no ruled, shaded or
  whitespace table: outlined glyphs the flag missed.
- **scan:** in OCR only (Vision reads a scan whole), a scanned page that holds no table yet and whose OCR text reads
  like a flattened table (three rows of figures within six lines) or on which the OCR boundary counted table rulings (two
  or more long horizontal strokes, a quarter of the frame's width, or vertical ones, an 8th of its height:
  `docslurp_ocr.py --table-rulings`, frame `rulings`). The boundary counts rulings only when it declares them (a local CLI,
  or a VM provider's `tableRulings`); a page without counts is routed on its text alone. Page frames and column rules
  draw long strokes too, so the trigger favours recall: a read that finds no table keeps nothing. The region is the
  whole page.
- **text:** in OCR only (Vision reads table pages whole), a born-digital page whose text layer holds a table: Doppler's
  count of text-layer tables it does not trust (`tableLayout.untrustedTables`) when it states one, else any ruled,
  whitespace or shaded-row table. The text layer has the cells, but its grid (row and column splits, header rows, spans)
  is inferred from placement. The region is the whole page; the read's tables replace the text-layer tables they cover
  (80% of a table's tokens), or the lines they flatten, and the rest of the page keeps its text layer. Unlike other
  regions, a read table is kept even when the page already holds a similar table. `DOCSLURP_AUTO_TEXT_TABLE_READS=off`
  (default `on`) stops these regions.

Auto renders the page image of a whole-page region (scan, text) at a long edge of 1,400 px
(`DOCSLURP_AUTO_TABLE_READ_LONG_EDGE`, 256-4000, or `off` for the page's default render): fewer image tokens per read
at a small cost in table fidelity. With `DOCSLURP_AUTO_COMPACT_TABLES=on` and a configured edge of at most
1,200 px, Auto also renders a bounded PDF page for raster, outlined and grid regions. It sends only the crop, appends new tables,
skips tables already present and keeps the surrounding text. Other inset reads use the original crop.

An uploaded single-frame image (PNG or JPEG) that the OCR engine read gets the same `scan` region over its whole frame when
its OCR text reads like a flattened table. It has no page facts, so OCR rulings and Doppler facts play no part. By default
the read sends the upload as it is, with the full prompt. With `DOCSLURP_AUTO_IMAGE_TABLE_READS=on` (default `off`; it
changes nothing for PDF pages), an Auto read whose long edge is at most 1,200 px, with compact reads on
(`DOCSLURP_AUTO_COMPACT_TABLES=on`) and an image downscale provider registered, is a compact read of the upload fitted to that
edge:

- The read is admitted first: the margin gate prices it under the image read profiles (`compact-*-image-1200`, which the
  pricing provider may size with the fit's cost), then the run's cost cap and attempt guard admit the fit.
- Only then does the image downscale provider fit the upload in its VM (`rasterFit.boundToEdge`: always, whatever the
  upload's header says, a JPEG under its own cache key). The bound (`longEdgeBoundPx`) rests on the VM's validated output,
  never on the customer's header. The worker never decodes the image.
- The read is one request with at most 3,072 output tokens: no second request on an empty or cut-off answer, and no
  second read on another host.
- When the fit fails for any reason (VM capacity or creation, a refusal, a timeout), the read is not sent and the page keeps
  its OCR text, with one warning; the stage does not fail or retry.

Without a downscale provider, or with the flag off, the image keeps the read it had before. Multi-frame images (TIFF, GIF)
and WebP get no image region.

Each region is grown by 6 pt and read like a mixed raster region (VM render, isolated crop, the run's vision route and
its attempt, spend and margin gates) with the `table-region` prompt: HTML tables, or an empty response when there is no
table or the image is a figure, diagram, chart, chemical structure, illustration or photo. Only HTML tables are kept (up to
eight per read), each rebuilt by the strict VM table reader; one the reader refuses is dropped, never kept as inert
markup. A table the page already holds (token F1 0.6 or more) is dropped too. These checks run before the read is
recorded: a read that keeps no table is recorded for its provider cost with outcome `discarded` and charges nothing, and a
page whose read keeps a table bills as a model read, like any region read.

On a scanned page each table replaces the OCR lines it flattened: a row is a line whose tokens are mostly in the table
(counted with multiplicity, assigned to the table that holds most of it, never a line of table markup); a table's rows
separated only by blank lines form a block, its largest block and neighbouring blocks of two or more of its rows across
one other line are removed, and elsewhere only a line of four or more tokens a table holds nearly word for word goes.
Elsewhere the tables are appended to the page. The placement helpers find HTML tables by index scans, keep their
regular expressions linear, compare at most 200,000 characters and 200 of the page's tables, and count shared tokens in
time linear in each text. When a line removed from a scan holds a figure no read table holds, nothing is removed and the
tables follow the text. A read whose page text is unavailable keeps nothing and charges nothing.
