# Vision reads born-digital math pages

A born-digital page's text layer flattens display math. A fraction's numerator and denominator drop onto their own lines
(`%H = × 100%`), vector arrows and hats print apart from their letter, and subscripts become plain digits (`C1V1`).
Routing already sends a few such pages a document to the vision model (the encoding-read cap, 3 pages plus 5% of the
document, at most 20), and serves the rest as text. Vision now reads every born-digital page with math evidence whole, as
it reads every table page. The selector is `smartestMathPageReads` in `worker/src/lib/math-page-vision.ts`; the settings
are in [model configuration](../model-configuration.md).

## Evidence

A page is a math page when any one of these holds, all of them computed by routing already:

- the page's text encodings place math (`encoding-math:text`);
- its text fonts draw four or more math characters (`plainUnicodeMath` bucket 3 or more, signal
  `encoding-math-text-chars`): textbooks often set equations in the body font, with no math flag;
- its own text routes it as formula-heavy.

A page whose math is carried as TeX or MathML source keeps the text layer that copies it. Glyph outlines or raster
strips with no math in the text (`encoding-math:vision` alone) are not evidence here.

## Measurement (2026-12-24)

Selection was replayed over the routing inputs of 500 pages from five open-licence textbook excerpts (chemistry,
biology and two physics volumes). Formula presence and scoring came from LaTeX transcribed from the page renders. Of
412 pages that are not table pages, 83 hold a formula.

| Evidence | Pages selected | With a formula |
|---|---:|---:|
| `encoding-math:vision` alone | 63 | 4 |
| `encoding-math:text` | 50 | 24 |
| text-font math characters, bucket ≥ 3 | 98 | 48 |
| formula-heavy route | 57 | 34 |
| **Union of the three, bucket ≥ 5** | 84 | 46 |
| **Union of the three, bucket ≥ 4** | 95 | 50 |
| **Union of the three, bucket ≥ 3 (shipped)** | 111 | 57 |

The shipped union finds 57 of the 83 formula pages (69%). It selects no biology page.

Math score (scorer v5.9, authored formula gold) of the Vision option on the 57 selected pages:

- Before: 13 of the pages were already read by routing's encoding reads and scored 99.7; the 44 served as text scored 54.8.
- After: if the 44 new reads score like the 13, Vision's textbook math rises from 76.7 to about 93 over all 118 scored
  pages. This is a projection, not a run.
- Missed: 26 formula pages carry no evidence above and stay text (mean math score 71.4 there).

On a 67-file panel of born-digital business and government documents (222 pages), the selector adds 11 pages (5% of
pages). Spot checks found no displayed math on them: Doppler's text-math flag fired on 8, and URL query strings
(`?y=2017&n=517311`) looked like assignments to the formula route on 3. A page read this way still returns its text,
so the cost is the extra read, not lost content.
