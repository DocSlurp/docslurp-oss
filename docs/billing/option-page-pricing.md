# Flat per-option page pricing

Every page of a job bills at its processing option's list price, once, whatever reads it. The option decides the
price; how DocSlurp reads a page (its text layer, OCR, a vision model, a second read of a table, an escalation) changes
the quality and our cost, never the customer's bill.

| Option | API value | Pipeline | Page class it bills |
| --- | --- | --- | --- |
| Native | `native` | Text layer and structure only (`fast` profile; legacy `fastest` with Read scans off) | `fast` |
| OCR | `ocr` | OCR with smart escalation: OCR for scanned PDF pages and image files, a second read of table regions on PDF pages where `DOCSLURP_TABLE_REGION_READS` enables it (`fastest` profile; legacy `auto`, or `fastest` with `readScans: true`) | `ocr` |
| Vision | `vision` | A vision model for every page that needs a read (`smartest` profile) | `rich` |
| Visual indexing | — | `indexingMode: "visual"` with `DOCSLURP_DEFERRED_PROFILES=1` (embeds every page image) | `rich` |

The pricing provider prices each class (`pageCredits(mode, pages)`, [pricing-provider.md](pricing-provider.md)); core
decides which class a page bills at. `optionPageClass` in `packages/shared/src/billing.ts` maps a pipeline to its class.

## How a run charges

The worker pins each new run to its option class on its first start (`run:page-billing-option-class`, worker
`pipeline/option-page-class.ts`). Charging then works as before, with every price taken from that class:

- A page read is charged once per run and page, as it is read, under the reader's metric (`ingest-page-ocr` for an OCR
  read, `ingest-page-rich` for a model read) with a deterministic id (`ocr:` or `rich:<run>:<document>:<page>`), priced
  at the option class. A retried checkpoint, a re-executed activity or a second reader of the page adds nothing.
- No output-token units: a long answer bills one page.
- An OCR read and then a model read of the same page settle to one option price. The database's settlement (migration
  0185) inserts the model read at its price minus the OCR charge, and both prices are the option's, so it adds 0.
- Pages no read charged bill at the option class when their document completes (`fast:<run>:<document>`, metric
  `ingest-page-fast`, `metadata.optionClass`), or at run completion for runs on the run-wide rule. Reprocess and
  reindex runs pay the provider's completion share of those pages, as before.
- A page read after its document's completion charge paid it (index-before-enrich: the document becomes searchable,
  then an enrichment stage reads the page) owes only the difference between its price and that charge's price per page,
  which is 0 under the option class (migration 20261206T0200). The read records `paidBy` (the completion charge's id),
  `upgradeFrom: "fast"` and `paidByCents`; it has no `upgradeOf`, since the completion charge also covers the document's
  other pages. Only a page's first read settles this way, only for a page inside the document's pages, and one completion
  charge pays at most as many later reads as it charged pages (`completion_paid_page_reads`). A later model read of a
  page whose OCR read was settled so is credited both. The run-wide completion charge is written after every stage, so
  no read follows it.
- Every charge carries `metadata.optionClass`. `readBy` still names what read the page.

Failed and withheld pages follow the earlier rules. A read that did not complete (timed out, failed, rejected or
discarded) charges nothing, and a page read before its document failed keeps its charge. A failed, cancelled or
PII-blocked document's unread pages bill nothing. A withheld PII page of a completed document bills like any other page.

Spend checks (page-basis measurements, OCR frame counts) weigh measured pages at the option class, so an OCR or
Vision run is checked against its real price. An upgrade read of a page owes nothing more.

### On-demand (deferred) indexing

A page materialized on demand bills like a page of a full run: once, at the materializing run's option class, whatever
read it (`billLockedMaterializedPages`).

- **One charge per page.** The page's single cross-run decision (`fee_billed_run`) is unchanged: a page another run
  decided is not charged again. A page the document's own ingest run already charged (a page image it embedded, a page
  it read) is decided by that charge: the ingest run is recorded as its decider and nothing new is charged.
- **Top-up only on a model read.** A run that reads, with a model, a page another run decided at a cheaper class adds the
  difference up to its own option price (`rich-upgrade:<document>:<page>`, once per page). A page decided at a cheaper
  class and never read again keeps that price, including in a later full index.
- **Reads never exceed the pin.** A run's class is fixed on its first range, and project settings are re-read for every
  range: a run pinned below `rich` makes no model read, and a run pinned `fast` reads no page.
- **Budget.** The per-query credit budget counts every page at the option price, text-layer pages included; a page that
  does not fit stays claimable.

Audio and video still bill by the minute. Optional features, chart export and storage are unchanged.

## Quotes

Run, reprocess and settings-change estimates (`estimatePipelineWork`) price pages × the option class: a full run quotes
the same figure at both ends. Office pages bill the option class too. Upload quotes and `/v1/billing/prices` come from
the deployment's pricing provider, which applies the same rule.

## Automatic-call value

The automatic-call gate can pass the run's class to the pricing provider (`AutomaticCallValueInput.pageClass`) for a
vision page read; the provider decides what the read is worth. Which reads pass a class is `marginPageClass` in
`pipeline/option-page-class.ts`; the others are valued as before.

A model read that adds no credits (the page was already charged) does not release its request from the organization's
uncharged-read budget: it still counts there. The exception is a page's first read that its document's completion charge
paid (`upgradeFrom: "fast"`): the page's one paid read, it releases like a charged read. A second read of that page (an
escalation, a region read of an OCR page) stays counted.

On a run's completion the worker logs `[option-pricing] run-usage` with the run's billed page credits, the provider cost
its calls recorded and its page reads by metric.

## Rollout and rollback

- A run uses option pricing only when, at its first start, every live worker advertises `billing.option-page-class`
  and `DOCSLURP_OPTION_PAGE_PRICING` is not `off`. A run that an earlier release started, billed or completed keeps
  per-read pricing until it ends, so no run is priced under both rules.
- A run that materializes pages on demand (a query or backfill run under deferred indexing) is pinned on its first range,
  by the same rule, under the run's row lock. A run that already charged a page keeps the rule its charges were made
  under. A fleet check that fails is retried, never read as "not ready".
- `DOCSLURP_OPTION_PAGE_PRICING=off` stops new runs from using option pricing and makes estimates price per read again.
  Set it on every process that quotes or runs work (API, web and workers) so quotes keep matching bills. Set it before
  rolling workers back to a release without the capability, and let pinned runs finish.
- The database refuses a page charge without `metadata.optionClass` on a run pinned to an option class (migration
  `20261205T1900_option_page_class_backstop`, error `DS001`): a worker of an earlier release cannot price a pinned run's
  pages by their reader; its activity fails and a current worker retries it. `docslurp.page_rules_guard = 'off'` turns
  the check off, as for the earlier page-rule backstops.
- Quotes follow the deployment's switch, not a run's pin: a run that starts while the fleet is still rolling out (pinned
  per read) can bill per read against a flat quote. Roll workers out before the API.
