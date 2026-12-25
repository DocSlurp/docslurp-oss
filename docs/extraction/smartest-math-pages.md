# Vision reads born-digital math pages

A born-digital page's text layer flattens display math. In the MVIDIA thermal handbook, the jacket heat-load fraction
loses its bar (`P = × 100%`, with `watts per jacket` and `jackets per rack` on their own lines), vector arrows and hats
print apart from their letter, and subscripts become plain digits (`P1V1`). Routing already sends a few such pages a
document to the vision model (the encoding-read cap: 3 pages plus 5% of the document, at most 20) and serves the rest as
text. With `DOCSLURP_SMARTEST_MATH_VISION=on`, Vision reads every born-digital page with math evidence whole, as it
reads every table page. The setting is off by default until a measured run shows no score component regresses. The
selector is `smartestMathPageReads` in `worker/src/lib/math-page-vision.ts`; the settings are in
[model configuration](../model-configuration.md).

## Evidence

A page is a math page when any one of these holds, all of them computed by routing already:

- the page's text encodings place math (`encoding-math:text`);
- its text fonts draw four or more math characters (`plainUnicodeMath` bucket 3 or more, signal
  `encoding-math-text-chars`): textbooks often set equations in the body font, with no math flag;
- its own text routes it as formula-heavy.

A page whose math is carried as TeX or MathML source keeps the text layer that copies it. Glyph outlines or raster
strips with no math in the text (`encoding-math:vision` alone) are not evidence here. Table pages and OCR-layer scans
belong to their own readers.

Known gap: a page of aligned equations that routing marks as a table goes to the table page reader only, so with
that reader off or its cap spent, it stays text.

## Measurement (2026-12-24)

Selection was replayed over the routing inputs of 500 pages: five 100-page excerpts from four open-licence textbooks
(chemistry, biology, and two volumes of physics). Formula presence and scores came from LaTeX transcribed from the
page renders.

**Selection**, over the 371 pages that neither the table page reader nor the OCR-layer reader takes, 67 of which
hold a formula. Counts include pages routing already reads for their encodings:

| Evidence | Pages | With a formula |
|---|---:|---:|
| `encoding-math:vision` alone | 64 | 4 |
| `encoding-math:text` | 38 | 18 |
| text-font math characters, bucket ≥ 3 | 77 | 37 |
| **Any of the three kinds of evidence (shipped)** | 89 | 46 |

The shipped selection finds 46 of the 67 formula pages (69%), and no biology page. Bucket 3 was chosen over 4 and 5
because each step up lost formula pages faster than it dropped pages without one.

**Math score of the Vision option**, over the 46 selected formula pages:

- 2 are already read through routing's encoding reads, and score 100.
- The other 44 are served as text today, and score 54.8. These are the pages the setting adds.
- 21 formula pages carry none of the evidence above and stay text (64.6).

Over all 118 pages scored for math (table pages included, which the table page reader handles), Vision scores 76.7
today. If the 44 new reads score like the formula pages Vision already reads whole (99.7 to 100), that rises to about 93. This is a
projection, not a run. The text and table scores of the newly read pages have not been measured.

**Business and government documents:** on 67 born-digital files (222 pages), the selector adds 11 pages (5%), none
with displayed math on a spot check. Doppler's text-math flag fired on 8 of them, and on 3 the formula route came from
URL query strings (`?order=4&rack=12`) that look like assignments. Their text and table scores under a vision read
have not been measured.

## Prompt

A math page read is a vision read like any other, with one change: on the default page prompt (`page-table-grid`,
GLM 5.3 Flash) it is sent `PAGE_MATH_TABLE_GRID_VISION_PROMPT`. That variant keeps the text, formula and table rules
and replaces the chart and diagram rules with one line: transcribe the text printed inside a figure (labels, symbols,
axis titles, ticks, legends), then its caption, and never describe the figure. The default rules ask for one line per
diagram relationship, and on textbook pages, where figures are mostly physics diagrams, that came back as written
descriptions of the figure, which are no text of the page. An illustration of the kind: a free-body diagram of an MVIDIA
H900 rack read back as `(Diagram: rack with arrows F_N up and w down)`. A run on another prompt
(a chosen template, another model's profile) is sent its own prompt unchanged. The flag travels on the page task
(`mathPage`); a task without it reads with the run's own prompt.

## Paired run (2026-12-24)

Both arms ran the same regression panel on the same release, one with the setting off and one with it on,
before the prompt above. The setting added 73 Vision pages, all in the three physics and chemistry excerpts. Scored
with figure text inside images as optional and formulas compared the same way on both sides:

| Component | Off | On | Change |
|---|---:|---:|---:|
| math, textbook pages | 76.6 | 91.7 | +15.1 |
| quality, all pages | 96.6 | 97.2 | +0.6 |
| tables | 100 | 100 | 0 |
| content | 99.0 | 98.7 | −0.3 |
| critical values | 98.3 | 98.0 | −0.3 |

Every other document scored the same in both arms. The content and critical-value loss sits on the three excerpts,
where the outputs carry figure descriptions; this prompt is meant to remove them, and has not been measured yet. The
setting stays off until a run with it shows no component down.
