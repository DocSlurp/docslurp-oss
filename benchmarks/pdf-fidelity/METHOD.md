# Scoring method

`docslurp-fidelity@v5.4-public` uses the Fidelity v5.4 scoring core with generic
page-furniture rules. The public harness takes reader-supplied labels and omits
source-specific reference preparation and furniture rules. Scores describe the
selected PDFs and labels, so publish the input hashes, reference manifest and
scorer revision with any comparison you want others to rerun.

## Alignment and aggregation

Each reference array entry describes one physical PDF page. A form feed
separates prediction pages. Extra empty segments at the end are discarded down
to the expected count. If the remaining count differs, or the file is missing
or invalid UTF-8, every labeled page in that PDF is scored against an empty
prediction. The scorer never shifts a page to improve a match. A `null`
reference page is emitted in the page report with all metrics unset.

Each summary mean weights its applicable pages equally. Null components do
not contribute to the mean or its denominator. Missing outputs contribute
their empty-output scores. Partial references contribute only the requested
component (and applicable table diagnostics) and use that component as
`quality`. A table-only reference needs every table on the page because
unlabeled tables can reduce precision. The `hallucGate` mean is the fraction
of applicable pages that pass.
Inspect failure counts alongside it, since an empty prediction invents no words.

## Page components

| Key | Calculation |
| --- | --- |
| `content` | Token multiset F1 over normalized prose, table cells and math. |
| `order` | SequenceMatcher ratio over normalized reading-order tokens, with autojunk disabled. |
| `paragraphs` | F1 over paragraph boundary anchors. Applies when the reference has more than one prose block. |
| `headings` | Fuzzy heading F1, independent of heading level. |
| `math` | Mean per-reference-span best matching window score. The score multiplies normalized similarity by coverage. |
| `tables` | Mean of the applicable `tableKeys`, `tableValues`, `tableAssoc` and `tableStructure` diagnostics. |
| `halluc` | Fraction of predicted words absent from the reference vocabulary, with allowances for split or joined words. Lower is better. |
| `hallucGate` | True when `halluc` is at most 0.05 and the longest consecutive run of invented words is under eight. |

Markdown and HTML wrappers, Unicode presentation variants, whitespace, math
carriers and compatible table forms are normalized on both sides. Math is
scored for transcription fidelity. For order and paragraph scoring, recognized
edge headers, footers, and page numbers are ignored on both sides. Reference
lines recurring at page edges can supply additional furniture signatures.
The page details retain the order and paragraph scores with furniture included.

## Table diagnostics

| Key | Calculation |
| --- | --- |
| `tableKeys` | Recall of header, row and section labels. |
| `tableValues` | Partial-credit F1 for values matched within aligned rows. Unmatched predicted values reduce precision. |
| `tableAssoc` | Partial-credit F1 for values placed under their mapped columns and correct labels in the aligned rows. |
| `tableStructure` | Row and column coverage and order, including fidelity of reference spans. |
| `tableUnits` | Accuracy of units or scale on correct numeric values where units apply. It is a diagnostic outside the table mean. |

The scorer parses candidate table views, aligns rows and columns, and applies
graded credit to cells. See [the implementation](scorer_v5.py) for the
alignment, numeric and text matching constants.

## Composite

`quality` is a weighted mean of applicable content, order, paragraphs,
headings, tables and math. Content and order have weight 1. The other
weights rise with reference evidence, capped at 1: paragraph boundaries
divided by 3, headings by 2, table cells by 12 and math spans by 4. The scorer
records the actual weights on the page. `qualityMean` is the unweighted
mean of those same components on fully labeled pages. Hallucination is
reported separately.
