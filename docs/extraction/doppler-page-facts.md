# Doppler page facts (`doppler-page-facts/1`)

Doppler computes compact per-page facts during the text pass it already runs: geometry, the text layer (visible and
invisible words, coverage), fonts, images with their codec, resolution and scan class, vector drawing (rules, grid score,
figure clusters), form fields, annotations, optional content, parse warnings and unusual features. The contract (field
meanings, levels, families) is Doppler's: `docslurp/page-facts/README.md` and `doppler-page-facts-1.schema.json` in
[DocSlurp/doppler](https://github.com/DocSlurp/doppler).

A sandboxed PDF provider returns them as `SandboxedPdfResult.pageFacts` beside the Markdown of the same VM job (one file
of a batch carries them on its text event). This page describes how the worker treats them.

## Trust

The facts come from a VM that read a customer file, so the worker treats every byte as hostile. The reader
(`worker/src/lib/doppler-page-facts.ts`, `parseDopplerPageFacts`):

- refuses input over a byte budget before parsing it: 256 KiB plus 12 KiB per page, at most 64 MiB; a stream with more lines (blank ones included) than the page count needs; and a
  missing or malformed doc line. Without a page count the host measured, facts are dropped;
- drops a line that is over 64 KiB, not printable ASCII (the contract escapes everything else), not JSON, of another
  schema or type, out of order, outside the host's page count, or unterminated at the end of the stream; a page that
  appears twice is unknown;
- accepts finite numbers only, ratios in 0..1, non-negative integer counts, closed enums (an unknown enum value is
  dropped, as the contract asks) and bounded lists; a family that fails any check, or whose counts contradict each
  other, is absent (unknown) while the rest of the page stands;
- reads the fields added within `/1` the same way: `vectors.grids` (at most 64, each box on the page within 1 pt, rows and
  columns positive counts; a bad list, a box off the page or a list without `gridsTruncated` makes `vectors` unknown),
  and per image `visibleWordsInside`/`invisibleWordsInside` (both or neither, within the page's own word counts) and
  `bytesPerPixel` (finite, non-negative; never on an inline image). A value that fails is unknown, never 0;
- reads Doppler #44's walker-parity fields as strictly: per grid `hRules` and `vRules` (integers 0..4,096), `outerSides`
  (0..4) and `connected` (a boolean), all four or none; per page `unlistedRuledGrids` (an integer 0..2,048, only with the
  grid list, and required once any grid has counts); per image `visibleWordsCentredInside`/`invisibleWordsCentredInside`
  (both or neither, within the page's own word counts, and never below the whole-box counts, since a word wholly inside
  has its centre inside). A partial or malformed count set, or a bad `unlistedRuledGrids`, makes `vectors` unknown; a grid
  with more distinct lines than the page has rules (what a `-glyphs` run can write) loses the page's thin-rule counts, which
  then read as an older build's; a bad centred pair is dropped (contradicting whole-box counts go too);
- reads the math and table encoding facts (family `mathtables`, [below](#math-and-table-encodings)) the same way: the three
  packed words all or none, each in range, agreeing with the full level's `mathFlags`/`tableFlags` and with the count
  nibbles that define a flag; readable fields (`text.unicodeMath`, `fonts.mathClasses`, `images.mathStrips` and per image
  `stripLike`/`inTextFlow`, `vectors.glyphOutlineClusters`, `vectors.ruleTables`, page `structure`, `mathRegions`,
  `mathLayout`, `tableLayout`, doc `mathmlFiles`) are kept when they validate, and boxes off the page drop their list;
- never reads `producer`, `creator` or `lang`, the document's own strings in the stream, nor any field it does not know; the run
  line's `version` and `commit` are kept only as a dotted version and a hex commit.

Facts that must be handed on (the first pass's stored batch result) go as canonical lines re-serialized from what the
reader kept (`dopplerPageFactsJsonl`), never as the guest's bytes.

Page counts for billing and limits stay the host's own (pdfpagecount). The facts' `pageCount` is kept only as
`reportedPageCount`. Missing or malformed facts never authorize a read or raise a charge.

## Modes

`DOCSLURP_DOPPLER_PAGE_FACTS`:

- `off`: facts a provider returns are dropped unread.
- `store` (default): parsed, and each known page's text layer and scan class recorded in `document_page_facts`
  (`text_layer`, `scan_class`; migration 0141) through `upsertPageFacts`. The walker's layout facts give the text layer
  when they have one; the facts give the scan class. The facts themselves are stored as
  `<artifact root>/doppler/<documentId>/images/page-facts.jsonl` (slot `doppler-page-facts`), beside the figure manifest
  ([Doppler figures](doppler-figures.md)), whatever the figure setting: canonical lines re-serialized from what the
  reader kept (`dopplerPageFactsJsonl`), never the guest's bytes, so without `producer`, `creator`, `lang` or any field
  the reader does not know. The file proxy serves it as text, behind the same artifact and PII checks as the folder's
  other files. Malformed or refused facts write no object.
- `use`: as `store`, and when the provider returned no layout facts the facts stand in for them: the mapped
  `PageLayoutFacts` are stored as `page-layout-facts` with `source: "vm-pdf-facts"`. The facts also stand in for the host
  probes the sandboxed route never runs (see [Routing evidence](#routing-evidence)).

An unrecognised value is `off`, logged as an error.

In every mode the facts never size a charge: page-equivalent billing reads no page sizes at extraction at all (a page's
area bills only from the pixels a reader renders). `use` does let valid facts steer routing where no walker facts exist, as layout facts do: a page the
facts show without words can be read by OCR or vision for the project that asked for it, billed by the host's page count.

## Routing evidence

The sandboxed PDF route runs none of the host's Poppler probes: page facts' `pdfimages -list` and `pdftotext`, page triage's
`pdfimages -list` and `pdfinfo` page sizes, the layout walker's `pdftotext -bbox-layout` run, and the OCR ledger's
`pdftotext`. Without them it had no page-image evidence (classify-route saw a sparse scan page as `unknown`) and no per-page
source rows in the ingest report. In `use` mode, `lib/doppler-page-facts-evidence.ts` builds both from the winning VM job's
facts, with no command:

- page-image evidence (`page-image-evidence`, `source: "doppler-facts"`, vision fallback on): the probe's sparse pages
  (fewer than `sparsePageWords` words in the text layer, invisible OCR words included, as `pdftotext` reads them), each
  with its significant, non-repeated image count and coverage under the probe's own rules (`minSignificantImagePixels`,
  `minSignificantImageCoverage`, and the repeated-furniture rule over significant placements in the probe's listing scope).
  No text-layer verdict: the probe judges the PDF's own layer, which facts do not carry, and judging the extracted Markdown or
  OCR text instead would call math, tables or OCR output garbled. `embeddedImageBytes` and `drawnBytesPerPage` are null:
  facts never read a stream, so the drawn-content hint stays off;
- per-page rows in `document_page_facts` (`facts_source = 'doppler-facts'`): `word_count`, `image_count` (image rows, as
  `pdfimages -list` counts them) and `text_bytes`, which is 0 for a page with no text layer and otherwise the extracted page's
  whitespace-collapsed bytes, or null for a page a model read (its text is OCR output, not the layer).

Only facts that cover the document count: a complete stream (a run line last), no dropped line, no failed page, no document
error or lock, every page of the host's own count present with the `text` and `geometry` families and a complete
`images.items` list. Any
less, in any mode but `use`, or when another extractor won, nothing is built and the route goes without, as before; the
stage records `dopplerFactsEvidence: { status: "skipped", reason }`.

No page count, size or charge comes from the facts: the page count stays the host's, page-equivalent areas come only from rendered pixels, extract-markdown's Rich reads stay the provider's `ocrPages`, and no page charge reads the facts these per-page rows
carry (text bytes, images): pages bill from the reads recorded for them (`db/page-base-fee.ts`). The same
`document_page_facts` table also holds the walker's `text_equivalents` and `area_equivalents`, which do raise a document's
`billing_pages` (`db/page-equivalents.ts`); the facts never write those columns. For one more release the rows are not
written for a run without a page billing pin, because a worker of the release before would still bill pages with no text
bytes and an image as scans from them at completion (`runHasNoPageBillingPin`). The evidence is routing evidence, though: like the probe's, it can make classify-route send a
sparse scan page to a vision read, and that read bills Rich when it happens, for a project with vision fallback on. To keep a
counting gap or hostile facts from turning text pages into reads, the facts must agree with the extraction: a page the facts
call sparse while the winning extraction read `sparsePageWords` or more words, and clearly more characters than the facts count, from it without a model (the provider's OCR,
host scan-fill and accepted critique pages are exempt) refuses the whole
document's evidence (`words-disagree`), and an image never counts for more of the page than its own box covers.

Commands the facts cannot retire, and why:

| Command | Feeds | Kept because |
|---|---|---|
| `pdfpagecount`, `pdftotext -f 1 -l 1` | page count, Poppler acceptance | billing and limits use the host's own count |
| layout walker (`pdfimages -list`, `pdftotext -bbox-layout`, `pdf_layout_facts.py`) | layout facts | page-equivalent billing reads neither's page sizes (area bills from rendered pixels). Facts with thin-rule counts and centred words (Doppler #44) stand in for the walker's ruled grids and words inside on pages the contract makes known (below); elsewhere a grid stays unknown, so a drawn table flattened to prose on such a page still needs the walker |
| OCR ledger `pdftotext` | Rich reads of an extractor that OCRs without saying so | billing evidence; never on the sandboxed route |
| `pdfinfo` before `pdftoppm` | render bounds, rendered page areas | bounds an untrusted render and sizes a charge |

## Mappings

Facts become page evidence (`pageEvidenceFromDopplerPage`, `worker/src/lib/page-evidence-doppler.ts`; the rules live in
`worker/src/lib/page-evidence.ts`), the one reading every consumer shares: the v2 router's page inputs, classify-route's
stored layout, cost stats and chart-export. `pageLayoutFactsFromDopplerFacts` projects it to `PageLayoutFacts`, so
classify-route and page-image evidence read the facts unchanged:

| `PageLayoutFacts` | from the facts |
|---|---|
| `words` | `text.wordCount` (null without `text`) |
| `invisibleWords`, `textLayer` | `text.invisibleWordCount`, `text.textLayer` |
| `widthPt`, `heightPt` | `geometry.widthPt`, `heightPt` (the CropBox with rotation; the walker uses CropBox ∩ MediaBox) |
| `images` | `images.items`: box, coverage, pixel size, bits, colour space and codec in the walker's vocabulary, ppi; `repeated` from `obj` across pages. Null when not computed or truncated |
| `images[].coverage` | `coverage`, capped by the image's own box over the page |
| `images[].wordsInside` | `visibleWordsCentredInside` + `invisibleWordsCentredInside` (Doppler #44: words whose box centre is inside, the walker's own test), else an older build's whole-box `visibleWordsInside` + `invisibleWordsInside`, and only when above `mixedScanMaxWordsInside` (2): such a count only blocks a read, and the walker's is at least as high. A count of 2 or fewer is null. Doppler's box is the part of the image inside its clip and the page, axis-aligned, where the walker counts centres in the whole placement's box; a rotated or skewed image clipped to its own size looks unclipped in the facts, so a low count can be below the walker's. Until Doppler reports the unclipped placement, facts never select a mixed-scan read |
| `images[].bytesPerPixel` | `bytesPerPixel`, one to one; null when absent (never 0). The exact declared `/Length`, where the walker divides `pdfimages -list`'s rounded size, so the two can differ near the scan-like threshold. What the file says, which a crafted file can inflate: a routing hint, never a billing input |
| `grids` | `[]` when there is no walker grid: fewer than 2 horizontal or 3 vertical rules on the page. With thin-rule counts (Doppler #44), the [walker-grid contract](#walker-grids) decides: the walker's grids when known, else null. Without them (an older build): `[]` from a complete `vectors.grids` list with no grid of two or more columns (one column is parallel rules: weak evidence); any other grid Doppler found is unknown (null), since its search is not the walker's (shaded boxes count as rules, column lines need no outer sides). Null too when `gridsTruncated`, at the drawing cap, or without the list |
| `tableCoverage` | 0 with a `[]` known from the list, else null, walker grids included: Doppler's grid `bbox` spans its grid search's group (shaded boxes and unconnected rules included), which can be far larger than the walker's box, its connected rules' extent, and the contract covers rows and columns only. Grid `coverage` is null for the same reason. Facts route a page table-heavy by rows, never by area, so a page the walker calls table-heavy only by coverage (ruled grids over 40% of it with fewer than 5 rows each, or borderless Markdown tables, whose boxes the walker adds) is missed |
| `tables` | null: tables come from the Markdown |

A page marked `xref-repaired-earlier` (an earlier page rebuilt the cross-reference table, so any of its facts may come
from an object the file holds twice) is low confidence: its layout facts keep only the page size (images, words, grids
and table coverage are unknown), the document gets no facts-built page-image evidence
(`xref-repaired-earlier`; the furniture rule is shared across pages), and chart export nominates nothing on the page.

### Walker grids

Doppler #44 adds, per grid, the distinct thin-rule lines the layout walker (`pdf_layout_facts.ruled_grids`) would count
(`hRules`, `vRules`), the sides they cover (`outerSides`) and whether they are one connected set (`connected`), and per
page `unlistedRuledGrids`: walker grids no listed grid stands for. Doppler's contract (its README, "Reading them as the
walker's grids") makes a page's walker grids **known** only when all of these hold:

- `gridsTruncated` is false;
- `unlistedRuledGrids` is present and 0;
- every grid has `hRules`;
- `parseWarnings` has neither `xref-repaired` nor `xref-repaired-earlier`.

The walker's grids are then exactly the grids with `connected`, `hRules` ≥ 2 and `vRules` ≥ 3, each a table of
`hRules - 1` rows by `vRules - 1` columns. Their coverage, and the page's `tableCoverage`, stay unknown: Doppler's box is
its grid search's, not the walker's (see the table above). Every other grid on a known page (shaded zebra rows, column
lines with one rule, stray underlines and ticks) is not a walker grid and is ignored. On a page that fails any condition
every grid is unknown (null); with `xref-repaired` that includes the page-level rule proof. Doppler's parity test over the walker's
public fixtures and the grid fixtures found no page known and wrong; pages it cannot match (`/Rotate 90` and `270`, rules
lighter than luminance 0.97, rows more than 8 body sizes apart, a set the grid search splits) come out unknown.

The contract covers facts from one `pdftotext -bbox-layout -rules -page-facts-fd N -page-facts-level full` run without
`-glyphs`, paired with that run's XHTML. Doppler's README lists `pdftomarkdown --page-facts` as outside it only because
that run's XHTML is not exposed for a walker to read; core never pairs facts with XHTML, it substitutes them. pdftomarkdown
runs one pdftotext (`-bbox-layout -wordmeta -rules`, plus `-compact-layout`, and `-images` with `--markers`) on the same
pass, and the README states its facts are byte-identical to pdftotext's for the same range, level and families
(`--markers` included), except under `--math`. Guest runs are ranged (`-f`/`-l`; long documents in host-planned shards with
context pages), and the run-wide rule budget and any later cross-reference rebuild depend on where the range starts:
Doppler withholds the counts in those cases, so they come out unknown. What remains is Doppler's documented residual: an
older `/Prev` section read lazily, which neither run can see. `pdftomarkdown --math` adds
`-glyphs`, which turns thin stencil masks into rules, so facts from a math batch (`DOCSLURP_FIRST_PASS_MATH=on` and a
project that did not opt out of math) lose the walker-parity fields and their whole grid list when they are accepted
(`withoutWalkerParityFacts`): such a page's grids are unknown (`gridsUnknown`, so the table path stays open), never an
older build's reading, which would call a one-column grid "no table" (council #467). Only the page's rule counts stay:
`-glyphs` only adds rules, so too few of them still proves there is no grid. A grid list whose distinct lines exceed the
page's rules (what a `-glyphs` run writes) is dropped the same way by the reader. Their math and table encoding words stand: they describe the PDF, not the conversion, and
are the same with or without `--math`, so a grid a math batch leaves unknown can still be settled by them
([below](#math-and-table-encodings)). The single-file guest never passes `--math`.

Facts are routing evidence from a VM that read a hostile file. A compromised guest can forge a connected grid, and so
route its own document table-heavy in `use` mode.
That reaches only the document's own organization and run (a batch is one org and run), and never a charge's size.

Facts never select a mixed-scan read (`mixedScanImage`): a low words-inside count is unknown (above). Walker layout still
does, for a page with native text and a placed, scan-like, readable image with at most 2 words inside.

The v2 router reads the same page evidence (`documentEvidenceFromDoppler`, then `pageInputFromEvidence` in
`worker/src/routing/page-input.ts`), with provenance `doppler-facts` and no thumbnail. A low-confidence page
(`xref-repaired-earlier`) reaches it as it reaches classify-route: only its size and features are known, so it offers no
image to the inset gate and no rule, math or text counts, and its grids are unknown, which is the table path (a full table
rule score), as in classify-route. Table paths that come only from unknown grids are capped per document as classify-route
caps table-leak reads (`routerTablePaths`, 3 + 5% of the pages, at most 20); the rest keep their own role, flagged
`table-path-capped`. A low-confidence or failed page's text layer is unread, so it is never served by a text-layer-only
target: its text roles become OCR, and a table or math role gets an OCR role beside it.

## Math and table encodings

Doppler's `mathtables` family names, per page, the encodings a router must tell apart, one fact per distinction (never one
score); the contract is the "Math and table encodings" section of Doppler's page-facts README. The host asks every
provider for it (`SandboxedPdfJob.pageFacts` and the batch's `options.pageFacts`: `{ include: ["mathtables"] }`, passed as
`pdftomarkdown --page-facts-include mathtables`) unless page facts are `off`. At the basic level it adds three integers a
page: the cheap router form.

| word | meaning |
|---|---|
| `mathBits` | bit i = 1 << i, names in `DOPPLER_MATH_FLAGS` (`worker/src/lib/doppler-encoding-facts.ts`) |
| `tableBits` | bit i = 1 << i, names in `DOPPLER_TABLE_FLAGS` |
| `encodingCounts` | 13 four-bit log2 buckets (0 for 0, else floor(log2 n) + 1, at most 15), nibble i at bits 4i..4i+3 (52 bits) |

`mathBits`:

| bit | name | route |
|---|---|---|
| 0 | `text-math` | text layer |
| 1 | `stacked-math` | text layer (2D math: the math reader's to lay out) |
| 2 | `actualtext-tex` | source (keep the text layer) |
| 3 | `alt-tex` | source (reserved: current Doppler never sets it) |
| 4 | `mathml` | source (reserved: current Doppler never sets it) |
| 5 | `raster-strips` | read the page |
| 6 | `glyph-outlines` | read the page |
| 7 | `type3-bitmap-font` | read the page: Type 3 glyphs the text layer cannot read (no usable Unicode) |
| 8 | `math-font-no-unicode` | read the page only when the run did not read math (`--math` reads glyph names), the page has no source, and 16 or more glyphs are unreadable |
| 9 | `plain-unicode-math` | text layer |
| 10 | `formula-struct` | text layer (reserved: current Doppler never sets it) |
| 11 | `math-matrix` | text layer |
| 12 | `analysis-truncated` | unknown |

`tableBits`:

| bit | name | route |
|---|---|---|
| 0 | `rule-grid` | text-layer table |
| 1 | `hrule-open` | text-layer table |
| 2 | `booktabs` | text-layer table |
| 3 | `whitespace` | text-layer table |
| 4 | `shaded-rows` | text-layer table |
| 5 | `tagged-table` | text-layer table (reserved: current Doppler never sets it) |
| 6 | `raster-table-like` | candidate only: a lossless image shaped like a table (charts and logos match too), never a read on its own |
| 7 | `outlined-text-grid` | read the page: a table drawn as glyph outlines has no text layer |
| 8 | `math-grid` | signal only (a ruled notation table can carry it too) |
| 9 | `analysis-truncated` | unknown |

`encodingCounts` nibbles, in order: math-font characters with a Unicode value, plain Unicode math, unreadable math glyphs,
math strips, glyph-outline clusters, formulas, TeX sources, MathML, ruled grids, rule tables, whitespace tables, structure
tables, math regions. A test pins every position (`worker/src/lib/doppler-encoding-facts.test.ts`).

**Reserved bits.** Current Doppler (from DocSlurp/doppler#51) never sets `alt-tex`, `mathml`, `formula-struct` or
`tagged-table`, nor the `encodingCounts` nibbles 5 (formulas), 7 (MathML) and 11 (structure tables): the structure-tree
walk that fed them was removed for memory safety. Their positions stay reserved and core keeps reading them as positive-only
signals (a set bit would still route as the tables above; an unset one is no evidence). In practice a page that carries its
formula's source is known only through `actualtext-tex` (TeX in an `/ActualText` span), and a tagged table only through the
other table bits. Font classes are by name: `fonts.mathClasses.otfMath` is a font whose name says Math (Cambria Math and
the like are `officeMath`), not a check of the program's `MATH` table.

**Unknown is never "none".** `pageEncodingRoute` reads a page's encodings as unknown, and routing keeps today's behaviour
for it, when the words are absent (an older build, or the family was not asked for), the page failed or is low confidence
(`xref-repaired-earlier`), either word sets `analysis-truncated` (a cap was hit, so a missing bit is not evidence), or a
word holds a bit this build does not name (Doppler appends names; an encoding we cannot route is not "no table"). The
reader also drops all three words when they contradict their own names or count nibbles.

**Where they go.** Each known page's route is attached to its layout facts (`PageLayoutFacts.encodings`, flags and
`mathRead` only; a stored route is re-derived from its flags when read back), and the three words are stored per page in
`document_page_facts` (`math_bits`, `table_bits`, `encoding_counts`; migration 0189), all three or none. Never a billing
input.

**Routing.** Encodings steer routing only when both `DOCSLURP_DOPPLER_PAGE_FACTS=use` (in `store`, the default, they are
parsed and stored, and the layout carries none) and `DOCSLURP_ENCODING_FACTS_ROUTING` is on (on in development and test,
off in production). Evidence routing (`stages/classify-route.ts`) then lets them **add, never remove**: they never settle a
ruled grid as "no table", never take a grid out of the table count, never relabel a page and never decline a read. A ruled
table of notation can read as `math-grid` alone, and a table of prose cells has no table bit at all, so an absent bit is no
evidence against a table. Exactly what they can change:

- **Add a table route:** a text-layer table bit (`rule-grid`, `hrule-open`, `booktabs`, `whitespace`, `shaded-rows`,
  `tagged-table`) on a page that no grid, Markdown table or aligned rows made table-heavy puts it on the table path
  (`encoding-table:<flags>`). A page with an unknown grid stays on the table path as before, with the same signal added.
- **Add a page read:** a table drawn as glyph outlines (`ocr-authorized:encoding-table-outlines`), or math only a read
  recovers (`ocr-authorized:encoding-math-unreadable`): raster strips, glyph outlines, Type 3 bitmap fonts, and unmapped
  math glyphs when the run did not read math, the page has no TeX or MathML source (today only `actualtext-tex`; the other
  source bits are reserved) and at least 16 glyphs are unreadable
  (`encodingCounts` bucket 5). A text-math page with dense operators and repeated relations but no math markup
  can also use a remaining slot when the text layer has flattened the formulas (`encoding-math-read:flattened`). A registered math page reader reads the math pages first when `DOCSLURP_MATH_PAGE_READER` is on
  ([OCR, math page reader](ocr.md#math-page-reader)); the rest stay on the hosted vision route.
  This requires aligned page text and skips known tables and pages with embedded formula sources. Other encoding
  reads have priority. Read reason `encoding`.
- **Cap those reads:** at most `encodingReadPageCap(pages)` pages a document (the table-leak cap's shape: 3 plus 5% of the
  pages, at most 20) are read because of the encodings: their own reads, and table-unreliable reads on a table route only
  they added. Pages with no native text go first, then the most unreadable math glyphs, then page order. The rest are the
  page as it is without the encodings (its route, hint and decision, signal `encoding-read-capped`), and are logged. A read
  the encodings add keeps the page's route (a code page is not relabelled degraded), and no hint they set asks for a read
  on its own.
- **Signals only:** `encoding-math:<route>`, `encoding-math-grid`, `encoding-table-raster-candidate`. They do not change
  the route, so they never reach the complexity or playbook summaries.

Whole pages are read: Doppler's math regions (full level) and the report's `mathUncertainRegions` name boxes to crop, but
evidence routing has no region scope yet. The upload estimator and the quote do not yet know about encoding reads, which is
one reason the routing flag stays off in production until they do and the reads have been measured there. Precision is not
measured yet either: on a corpus of 638 ordinary pages the encodings added 30 reads to 24 the page evidence made, mostly
`glyph-outlines` and `type3-bitmap-font` on CVs, forms and annual reports (decorative glyph drawings and bitmap fonts
that are not math). Measure, and tighten those flags, before turning the routing on in production.

A page's encodings are unknown also with `xref-repaired` or a drawing cap (`vectors.limitHit`, `limit-hit`,
`drawing-limit`), as for the walker grids. Doppler writes the words at the basic level with `-include mathtables` and at
the `full` level (which includes `mathtables`); core reads them from either. Facts without them (an older build, a provider
that returns none, the walker alone) leave every page unknown.

The v2 page router's trust cascade keeps its own math gate on `mathGlyphRatio` (0.01, `PAGE_MATH_GLYPHS` in
`worker/src/lib/page-evidence.ts`), which these facts do not change.

## Removed headers and footers

`pdftomarkdown --furniture-out FILE` writes the running headers, footers and page numbers it removed from the Markdown as
`doppler-furniture/1` JSON lines: a `header` line, one `line` line per removed line (`page`, the PDF page number; `edge`,
`top` or `bottom`; `text`), and an `end` line (`lines`, `truncated`). A VM PDF provider returns it as
`SandboxedPdfResult.furniture` when the job asks (`furniture: true`, set unless `DOCSLURP_DOPPLER_FURNITURE=off`).

The host parses it with a strict reader (`worker/src/lib/doppler-furniture.ts`): ASCII only, a byte budget that grows with
the host's page count, at most 8 lines a page, 512 characters a line and 20,000 lines a document, pages within the host's
own count. Control and direction characters and runs of `<<<` or `>>>` become spaces. A refused stream is dropped and never
fails the run. What it keeps is stored as canonical lines at `doppler/<document>/furniture.jsonl` (slot
`doppler-furniture`), never on a run with a PII policy (which also never asks for them or keeps them in the first-pass replay
cache). Structured extraction reads that file only at the document's own key, bounded by the same byte budget, and appends
the lines a page's final text does not contain whole, as untrusted context between run-derived markers; evidence cites a
furniture page only when its line was in a read. `DOCSLURP_DOPPLER_FURNITURE=off` also stops that read. They are never billed, routed on or written to the Markdown.

With `DOCSLURP_PAGE_FURNITURE_SPLIT=on` (off by default while it is validated on the evaluation corpora), the same file also
holds the page furniture the host moves out of any reader's page text (`worker/src/lib/page-furniture-split.ts`): a printed
page label alone on an edge line ("12", "- 12 -", "Page 3 of 40"), an edge line repeated at the same edge across pages
(exactly, keeping its first occurrence in the body, or with a number that advances with the page beside a page word), and
explicit publisher lines at an edge (a download stamp, "Please cite this article as", an ISSN or ISBN line, and at the bottom
edge a copyright notice, a volume and issue line or a bare DOI). Only lines peeled from a page's edges move. Structural
Markdown never does: headings, table rows with or without outer pipes, list items, quotes, HTML, images, links, math and
code (a fence open across a page break included). Order, invoice and other identifier numbers that advance with the page stay;
a bare number or an "N/M" label stays when the page has little body or the number reads as a value (under a label, beside
another figure, a year, a fraction with no plausible page total); and a page is never emptied. Doppler's lines come first, a
page gives up at most as many lines as structured extraction's furniture context shows (four), and the split is declined
whole when the merged file would pass its line caps or its byte budget. The file is written before the body Markdown
(`markdown/<document>.body.md`); if the body cannot be written the file goes back to the reader's lines and the body keeps
its furniture, so a line never leaves the body without being stored. A document whose furniture moved is not reused for a
copy with the same bytes (the copy extracts again, with its own furniture file), and the first pass's scan OCR recovery keeps
the OCR text's own location. Nothing moves on a run with a PII policy.

## Page router

With `DOCSLURP_DOPPLER_PAGE_FACTS=use` and the v2 page router in `shadow` or `active`, the router reads its page features
from these facts instead of probing the PDF (`createDopplerFactsProbeRunner`, `worker/src/routing/probe/doppler-facts-runner.ts`):

- route-pages reads the canonical facts extract-markdown already stored (`<artifactRoot>/doppler/<documentId>/images/page-facts.jsonl`,
  slot `doppler-page-facts`; written in `store` and `use` before the stage commits). It reads only the address recorded in the current run's
  `doppler-page-facts` slot, and only when that address is the key `dopplerFolderKey` gives for this run and document (a
  file left at the key by a failed attempt or an earlier run, without a current-run slot, is never read), re-validates it with `parseDopplerPageFacts` bounded by the document's page count and
  the reader's byte budget, and never opens the PDF.
- Facts that are missing, refused, oversized, for an unreadable document, for fewer pages than the host counted, or with
  every page failed are unavailable: no plan is written and the document keeps v3 routing (`page-route-fallback`). Missing
  or refused facts never authorize a model read or a charge. Valid facts (including a failed page, as the native probe's
  failed row) steer the plan like probe rows do, read as page evidence, within the run's quality tier and cost cap. In `active` mode the facts must
  cover every host page, so a locked row on a multi-page document is unavailable there. A doc line that says a user
  password is required gives the locked row.
- On a sandboxed deployment (the checks extract-markdown uses for `sandboxed-pdf-deployment` and for a project whose PDF
  extractor order names vm-pdf, `sandboxed-pdf-route`, plus `NODE_ENV=production` or the service profile) every host-side PDF access in the router is refused before it happens: the native probe, its
  encrypted-file byte scan, thumbnails, inset renders and clips and the table gate. A refusal is logged as an error and
  recorded as `page-route-host-pdf-refused`. Without facts mode `use` a sandboxed deployment writes no plan.
- Facts carry no pixels, so image decision models are skipped (`decision-model-skipped:no-host-pixels:<ids>`) and their
  pages take the existing escalation path; text-only decision models still run.

Shadow telemetry compares the facts-driven plan with v3. Each `page-route-decision` row carries `probeSource` and
`shadowComparison` (`routerRoles`, `routerNeedsPixels`, `v3Route`, `v3OcrAuthorized`, `v3NeedsPixels`, `agreesWithV3`);
`page-route-chunk-estimate` carries the document totals (`pages`, `compared`, `agree`, `routerOnlyPixels`, `v3OnlyPixels`).
The router needs pixels for any role beyond `accept-text` or `skip`; v3 does for any route other than `straightforward-text`
or an authorized OCR decision.

## Chart and diagram candidates

Chart export (`worker/src/chart-export/facts-candidates.ts`) reads the facts again from the document's
`doppler-page-facts` slot (the canonical lines above), through the same strict reader, bounded by the host's page count
and byte budget. No slot, or facts the reader refuses, leaves chart export exactly as it was. Unlike the page router,
chart export also reads a slot a partial reprocess seeded from an earlier run of the same document (the same source
bytes); it never reads another document's facts.

**Candidates (`use` only, and only without a router plan, which owns chart labels when it exists: with the page router
in `shadow` or `active` on these facts, its plan's labels are used instead).** A page or region is
a candidate from its structure, not its words. Each candidate carries the cluster or image box as its crop, so the model
reads that crop; a facts candidate whose crop cannot be made is not read at all (never the whole page). A page whose
CropBox differs from its MediaBox, or whose size is outside 1–14,400 pt, gets no facts boxes (unknown):

| rule | stands alone | needs the keyword route on its page |
|---|---|---|
| figure cluster (curved or diagonal drawing) at least 48 pt on its short side, 6 paths, 2–90% of the page | the page's `uncoveredRatio` ≥ 0.6, or `coverage` × `uncoveredRatio` ≥ 0.15 (a large non-text vector area) | `uncoveredRatio` 0.3–0.6 |
| placed image, 4–85% of the page, at least 96 samples a side, not a stencil mask, on a page whose `scan` is `none` | never: photos are common | always |

Never candidates: a page with `uncoveredRatio` below 0.3 (underlines, boxes around text, ruled tables), thin rule-like
clusters, a scan page's images, and furniture: an image `obj` or a cluster box that recurs on at least 3 pages and 20% of
the pages with facts (logos, headers, borders). At most 4 candidates a page, largest first, and 500 a document. The keyword route
(`chart-or-figure`) stays a vote: alone it is still low confidence; a facts candidate on its page replaces its whole-page
read with crops. The thresholds are general structure limits (`FACTS_CANDIDATE_RULES`), set from the contract's field
meanings, not from any evaluation document.

Known gap: Doppler clusters only curved or diagonal drawing, so an axis-aligned bar chart drawn only with rectangles has no
cluster box to crop and is left to the other signals.

**One read per repeated picture (`store` and `use`; `off` turns it off).** Before a model reads a crop or an image,
candidates are grouped by the facts' image object number and the media map's content hash (sha256), transitively, within
the document only. An image-backed candidate (image routing, a router image inset) takes a facts `obj` only when its box
and the image's agree to IoU 0.9, and never from a stencil mask, the page's scan image, or two objects in one place; a
vector cluster or router region never takes one. Only a placement the facts show nothing drawn over shares a read: no
figure cluster crossing its box and no text over images on its page (one base image under different data points or
labels is different pictures). Without facts for its page a placement is never grouped, so a document without facts
reads as before. The first placement whose read the provider answers stands for the
group; the other placements reuse its visual with no call and no charge. A read that failed before an answer, or a
whole-page read (a crop that failed), stands for nothing; a placement waiting for it reads for itself, within the read
cap checked again after the wait. Visual candidate stats count a group
once (so measured estimates price the reads that will be made), and the stage stats record
`chartExport.dedupe: { groups, placements, readsAvoided }` and, with `use`, `chartExport.factsCandidates` per rule.

Charges are per read made, as before: a reused placement has no answered call, so it is never charged. Nothing about the
facts sizes a charge.

Known limits: clusters cover curved and diagonal drawing only, so an axis-aligned overlay (rectangles drawn over a base
image) is not seen; one image object drawn with different clips (sprites, crops of one large image) is treated as one picture;
a reused `none` answer leaves a later placement's middling deterministic spec unused; and the same chart image on many
pages counts as furniture for nomination (other signals still list it, and it is then read once). In `use`, standalone
vector candidates are a new source of reads that a first estimate built on the per-page prior does not see until stats
are recorded; the read cap per document still bounds them.
