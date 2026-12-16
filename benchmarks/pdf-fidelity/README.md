# PDF extraction benchmark

Send a folder of PDFs through DocSlurp and score the returned Markdown against
your own page references. The scorer runs offline and reports each component
with its own denominator. [Scoring method](METHOD.md)

## Run DocSlurp

Use Node.js 22 or later and a DocSlurp server API key with the `ingest` and
`artifacts` scopes. Set `DOCSLURP_API_KEY` in your environment. From this directory:

```sh
node run.mjs mvidia-pdfs docslurp-smartest --quality smartest
```

The runner reads a flat directory of PDFs, submits one file at a time using
[Extract mode](../../docs/extract.md), and saves the original Markdown in a new
output directory. Each PDF must fit the multipart upload limit
(25 MB by default). Normal extraction charges apply. Keep the directory private
if it contains sensitive documents. The runner and scorer create their output
directories with owner-only permissions on POSIX systems. The runner uses the
default project unless you pass `--project`. For another deployment, set
`DOCSLURP_URL` to its API origin. Use `--quality fastest`, `auto`, or `smartest` to freeze the quality mode.

`settings.json` records the input names and settings. `run.jsonl` records file
hashes, accepted run IDs, effective extraction settings, wall time and failures.
Exit status 2 means at least one file failed or the service reported a different
or unverified quality. The runner keeps any downloaded Markdown for inspection.
Check each completed entry's `extraction` before attributing its score to a tier.

A timeout (default 600 seconds per file, adjustable with `--timeout-seconds`)
ends the local wait. The run may still complete on the
service. Consult the recorded IDs before submitting again. Extracts expire
according to the service's default retention policy.

## Freeze the references

Write one UTF-8 JSON Lines record per PDF. Copy the exact PDF basename into
`file`. Use a `pages` array in physical page order, including blank and
unlabeled pages. Each string is one page of independently transcribed Markdown.
Use `""` for an intentionally blank reference and `null` for an unlabeled page.
Use real Markdown headings, blank lines between paragraphs, math delimiters
and pipe or HTML tables. Use HTML `rowspan` and `colspan` for merged cells.

```jsonl
{"file":"MVIDIA shipping manifest.pdf","pages":["# MVIDIA shipping manifest\n\n| Item | Units |\n| --- | ---: |\n| Bulk GPUs | 24 |\n| Leather jackets | 8 |",null]}
```

For a page with only verified table or formula labels, use an object like
`{"scope":"math","markdown":"$G = 24 + 8$"}`. The allowed scopes are `tables`
and `math`. A table-only reference should label every table on the page.
Keep the PDF bytes, labels, page selection and scoring version the
same for every parser. Include a manifest record for every PDF you submit so
failed documents remain in the comparison.

## Score the outputs

Use Python 3.10 or later. Install the pinned scorer dependencies and run:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python score.py mvidia-references.jsonl docslurp-smartest docslurp-scores
```

`pages.jsonl` gives each page's component scores, applicability, and diagnostics.
`summary.json` reports the mean and number of scored pages for each metric,
plus the counts of missing or unaligned outputs. The two files go in a new
directory. See [the method](METHOD.md) for the formulas and failure rules.

To compare another parser, submit the same PDFs with your own API key using
that parser's client. Save its raw page Markdown in a separate flat directory,
with one UTF-8 `<PDF stem>.md` per PDF and a literal form feed (U+000C) between
pages. Preserve empty pages and leave the file absent if extraction fails.
Then score the directory with the same references:

```sh
.venv/bin/python score.py mvidia-references.jsonl other-parser other-parser-scores
```

This harness measures extraction fidelity. Its serial upload timings include
transfer, queueing, polling and retrieval.
