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

**Selection**, over the 412 pages that are not table pages, 83 of which hold a formula. Counts include pages routing
already reads for their encodings:

| Evidence | Pages | With a formula |
|---|---:|---:|
| `encoding-math:vision` alone | 63 | 4 |
| `encoding-math:text` | 50 | 24 |
| text-font math characters, bucket ≥ 3 | 98 | 48 |
| formula-heavy route | 57 | 34 |
| Union of the three, bucket ≥ 5 | 84 | 46 |
| Union of the three, bucket ≥ 4 | 95 | 50 |
| **Union of the three, bucket ≥ 3 (shipped)** | 111 | 57 |

The shipped union finds 57 of the 83 formula pages (69%), and no biology page.

**Math score of the Vision option**, over the 57 selected formula pages:

- 13 are already read through routing's encoding reads, and score 99.7.
- The other 44 are served as text today, and score 54.8. These are the pages the setting adds.
- 26 formula pages carry none of the evidence above and stay text (71.4).

Over all 118 pages scored for math (table pages included), Vision scores 76.7 today. If the 44 new reads score like
the 13, that rises to about 93. This is a projection, not a run: the 13 were chosen by routing's encoding-read order,
not at random. The text and table scores of the newly read pages have not been measured.

**Business and government documents:** on 67 born-digital files (222 pages), the selector adds 11 pages (5%), none
with displayed math on a spot check. Doppler's text-math flag fired on 8 of them, and on 3 the formula route came from
URL query strings (`?y=2017&n=517311`) that look like assignments. Their text and table scores under a vision read
have not been measured.
