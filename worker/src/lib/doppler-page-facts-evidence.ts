/**
 * Routing evidence built from Doppler page facts (`doppler-page-facts/1`, validated by lib/doppler-page-facts.ts) for a PDF the
 * sandboxed provider extracted. That route never runs the host's Poppler probes (page facts' `pdfimages -list` and `pdftotext`,
 * page triage's `pdfimages -list` and `pdfinfo`), so without this it goes without page-image evidence and without the ingest
 * report's per-page source rows. Pure: no I/O, no clock, no command.
 *
 * Rules:
 * - All or nothing. The facts must cover every page of the host's own count with the families the evidence reads
 *   (`dopplerFactsCoverEvidence`): a complete stream, nothing dropped, no document error or lock, and per page `text` plus a
 *   complete `images` list. Anything less is a refusal with a reason, and the caller keeps today's behaviour (no evidence);
 *   nothing is guessed or filled in.
 * - Same rules as the probes. Sparse pages, significant images and repeated page furniture follow page-image-evidence.ts and
 *   PAGE_RASTER_ROUTING. Text-layer quality is assessed on the extracted page text with its Markdown and HTML markup taken
 *   out (`extractedPagePlainText`), and only an unreadable (`garbled`) layer is reported: see `garbledExtractedPages`.
 * - Never billing. Page counts stay the host's (pdfpagecount); the facts' own `pageCount` is never read. The per-page rows carry
 *   no size and no read, and no page charge reads page facts (page-base-fee.ts bills recorded reads only).
 */
import { PAGE_RASTER_ROUTING, assessTextLayer } from "@docslurp/shared";

import { MIN_SIGNIFICANT_IMAGE_COVERAGE, MIN_SIGNIFICANT_IMAGE_PIXELS, SPARSE_PAGE_WORDS, pageEvidenceWordCount, type PageImageEvidence, type PageTextLayerEvidence } from "./page-image-evidence.js";
import { dopplerPageFactsLowConfidence, type DopplerPageFacts, type DopplerPageFactsDocument } from "./doppler-page-facts.js";
import { isFurnitureShare } from "./page-evidence.js";
import { PAGE_FACTS_MAX_PAGES, plainTextBytes, type PageFactUpsert } from "../pipeline/page-facts.js";

/** `document_page_facts.facts_source` and the page-image evidence artifact's `source` for facts-built evidence. */
export const DOPPLER_FACTS_EVIDENCE_SOURCE = "doppler-facts";

export type DopplerFactsCoverage =
  | { covered: true; pages: number }
  | { covered: false; reason: string };

/** Pages of facts a document's evidence reads at most (the facts reader bounds lines by the host count; this bounds work). */
const MAX_EVIDENCE_PAGES = 100_000;

type CoveredPage = DopplerPageFacts & { geometry: NonNullable<DopplerPageFacts["geometry"]>; text: NonNullable<DopplerPageFacts["text"]>; images: NonNullable<DopplerPageFacts["images"]> & { items: NonNullable<NonNullable<DopplerPageFacts["images"]>["items"]> } };

function coveredPage(page: DopplerPageFacts | undefined): page is CoveredPage {
  if (!page || page.failed || !page.text || !page.images || !page.geometry) return false;
  const images = page.images;
  return !images.truncated && !images.itemsTruncated && Array.isArray(images.items) && images.items.length >= images.imageCount;
}

/**
 * Whether `facts` cover every page 1..`pageCount` (the host's own count) with what the evidence needs. A refusal names the
 * first reason, for the log; the caller then keeps the probes' behaviour.
 */
export function dopplerFactsCoverEvidence(facts: DopplerPageFactsDocument | undefined, pageCount: number): DopplerFactsCoverage {
  if (!facts) return { covered: false, reason: "no-facts" };
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > MAX_EVIDENCE_PAGES) return { covered: false, reason: "page-count" };
  if (facts.summary.pageCount !== pageCount) return { covered: false, reason: "page-count-mismatch" };
  if (!facts.summary.complete) return { covered: false, reason: "incomplete" };
  if (facts.summary.linesDropped > 0) return { covered: false, reason: "lines-dropped" };
  if (facts.summary.pagesFailed > 0) return { covered: false, reason: "pages-failed" };
  if (facts.doc.error) return { covered: false, reason: "doc-error" };
  if (facts.doc.locked) return { covered: false, reason: "locked" };
  if (facts.pages.size !== pageCount) return { covered: false, reason: "pages-missing" };
  for (let page = 1; page <= pageCount; page += 1) {
    const entry = facts.pages.get(page);
    if (!entry || entry.failed) return { covered: false, reason: "pages-missing" };
    if (!entry.text) return { covered: false, reason: "text-family-missing" };
    if (!entry.geometry) return { covered: false, reason: "geometry-missing" };
    if (!coveredPage(entry)) return { covered: false, reason: "images-family-incomplete" };
    // A page whose facts may come from an object the file holds twice (an earlier page rebuilt the xref) is low confidence:
    // its image sizes, and so the furniture rule other pages share with it, are unknown. All or nothing, as above.
    if (dopplerPageFactsLowConfidence(entry)) return { covered: false, reason: "xref-repaired-earlier" };
  }
  return { covered: true, pages: pageCount };
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;

/**
 * An item's share of its page, never more than its own box allows: the reported `coverage` capped by the validated `bbox` over
 * the validated page size, so a forged coverage on a small box cannot pass for a full-page scan.
 */
function itemCoverage(item: CoveredPage["images"]["items"][number], page: CoveredPage): number {
  const pageArea = page.geometry.widthPt * page.geometry.heightPt;
  if (!(pageArea > 0)) return 0;
  // Clipped to the page first (either orientation, so a rotated page's box is never cut short): a box outside it covers nothing.
  const side = Math.max(page.geometry.widthPt, page.geometry.heightPt);
  const clip = (n: number) => Math.min(side, Math.max(0, n));
  const [x0, y0, x1, y1] = item.bbox.map(clip) as [number, number, number, number];
  const boxShare = (Math.abs(x1 - x0) * Math.abs(y1 - y0)) / pageArea;
  return Math.max(0, Math.min(1, item.coverage, boxShare));
}

/**
 * Scan-like as shared `scanLikeImage` judges a placed image: ink on paper rather than a photograph. A stencil mask
 * (`imageMask`) is one bit per pixel by definition. An image whose stored size is unknown is not scan-like.
 */
function scanLikeItem(item: CoveredPage["images"]["items"][number]): boolean {
  return item.imageMask || item.bpc === 1 || item.filter === "ccitt" || item.filter === "jbig2" ||
    (typeof item.bytesPerPixel === "number" && item.bytesPerPixel <= PAGE_RASTER_ROUTING.scanLikeMaxBytesPerPixel);
}

/** Pages whose image listing the probe reads for furniture beyond the sparse pages (page-image-evidence.ts LISTING_SCOPE_PAGES). */
const LISTING_SCOPE_PAGES = 1000;

/** An item's share of its page when it is significant as the probe judges a listed image (readable pixels, placed share), else null. */
function significantShare(item: CoveredPage["images"]["items"][number], page: CoveredPage): number | null {
  const share = itemCoverage(item, page);
  return Math.min(item.px[0], item.px[1]) < MIN_SIGNIFICANT_IMAGE_PIXELS || !(share >= MIN_SIGNIFICANT_IMAGE_COVERAGE) ? null : share;
}

/**
 * Furniture as the probe finds it (summarizeImageListing): an image object whose significant placements fall on at least
 * repeatedImageMinPages pages, and on at least repeatedImageMinShare of the `scope` pages listed (pages 1..scope).
 */
function repeatedSignificantObjects(facts: DopplerPageFactsDocument, scope: number): Set<number> {
  const pagesOf = new Map<number, Set<number>>();
  for (let pageNumber = 1; pageNumber <= scope; pageNumber += 1) {
    const page = facts.pages.get(pageNumber) as CoveredPage;
    for (const item of page.images.items) {
      if (item.obj === undefined || significantShare(item, page) === null) continue;
      const set = pagesOf.get(item.obj) ?? new Set<number>();
      set.add(pageNumber);
      pagesOf.set(item.obj, set);
    }
  }
  const out = new Set<number>();
  for (const [obj, set] of pagesOf) {
    if (isFurnitureShare(set.size, scope)) out.add(obj);
  }
  return out;
}

/**
 * How far a page's extracted characters may exceed the facts' own count before the two disagree: the converter may add
 * list markers and image alt text, never a quarter of a page. Measured 2026-12-28 over 1,179 converted PDFs: on all 35
 * documents where only the word counts disagreed, the extraction held no more characters than the facts.
 */
export const FACTS_TEXT_TOLERANCE = { ratio: 1.25, chars: 20 } as const;

/** Visible characters of a page's text (`extractedPagePlainText`), as the facts count them: no whitespace, an entity is one. */
function visibleCharacters(plain: string): number {
  return [...plain.replace(/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi, "x").replace(/\s+/gu, "")].length;
}

/**
 * An extracted page as its text layer reads, for counting: `extractedPagePlainText` over as much of the page as the word
 * counter reads, with image alt text left out (a figure placeholder is the converter's word, not the page's).
 */
function countedPageText(markdown: string): string {
  return extractedPagePlainText(markdown.slice(0, COUNTED_PAGE_CHARS).replace(/!\[[^\]\n]{0,400}\]\([^)\n]{0,2000}\)/g, " "), COUNTED_PAGE_CHARS);
}

/**
 * A page's words for the sparse rule. The facts count runs between spaces ("2026/27" is one word, a line of Japanese is one
 * word); the probe and the router count by script (`pageEvidenceWordCount`). Where the facts call a page sparse, the
 * extracted text without its markup is counted the same way and the larger count holds. A page whose facts count no word has
 * none, and a page read from its pixels keeps the facts' count: its text is not the layer's.
 */
function layerWords(page: DopplerPageFacts, text: string | undefined, fromPixels: boolean): number {
  const words = page.text?.wordCount ?? 0;
  if (words === 0 || words >= SPARSE_PAGE_WORDS || fromPixels || !text) return words;
  return Math.max(words, pageEvidenceWordCount(countedPageText(text)));
}

/**
 * The first page whose facts call it sparse (fewer than SPARSE_PAGE_WORDS words in its text layer) while the winning
 * extraction read SPARSE_PAGE_WORDS or more words from it without OCR, and clearly more characters than the facts count
 * (`FACTS_TEXT_TOLERANCE`); null when every page agrees. Such facts do not describe this file and are not evidence. Words
 * alone never disagree: the two sides split them differently (`layerWords`), and one page refuses the whole document. A page
 * the provider says it OCR'd is exempt: its words came from the pixels, not the layer (as the probe reads such a page).
 */
export function dopplerFactsTextDisagreement(
  facts: DopplerPageFactsDocument,
  pageTexts: readonly string[],
  ocrPages: ReadonlySet<number> = new Set(),
): number | null {
  for (const [index, text] of pageTexts.entries()) {
    const pageNumber = index + 1;
    const layer = facts.pages.get(pageNumber)?.text;
    if (!layer || layer.wordCount >= SPARSE_PAGE_WORDS || ocrPages.has(pageNumber)) continue;
    const plain = countedPageText(text);
    if (pageEvidenceWordCount(plain) < SPARSE_PAGE_WORDS) continue;
    if (visibleCharacters(plain) > layer.charCount * FACTS_TEXT_TOLERANCE.ratio + FACTS_TEXT_TOLERANCE.chars) return pageNumber;
  }
  return null;
}

/** Facts that passed every gate (`checkDopplerFactsEvidence`): the evidence builders read only these. */
export interface CheckedDopplerFacts {
  facts: DopplerPageFactsDocument;
  pageCount: number;
  pageTexts: readonly string[];
  ocrPages: ReadonlySet<number>;
}

export type DopplerFactsEvidenceCheck =
  | { ok: true; checked: CheckedDopplerFacts }
  | { ok: false; reason: string; page?: number };

/**
 * The one check facts pass before any evidence is built from them, run once per document: they cover every page of the
 * host's count (`dopplerFactsCoverEvidence`), the extracted text is page-aligned to that count, and no page's facts
 * disagree with it (`dopplerFactsTextDisagreement`, reason `words-disagree` with the page). `pageTexts`: the winning
 * extraction's page-aligned texts (or a function giving them, called only for covering facts), null when the text has no
 * reliable page breaks; `ocrPages`: pages the provider (or a
 * model) read, whose words came from the pixels.
 */
export function checkDopplerFactsEvidence(args: {
  facts: DopplerPageFactsDocument | undefined;
  pageCount: number;
  pageTexts: readonly string[] | null | (() => readonly string[] | null);
  ocrPages?: ReadonlySet<number>;
}): DopplerFactsEvidenceCheck {
  const coverage = dopplerFactsCoverEvidence(args.facts, args.pageCount);
  if (!coverage.covered) return { ok: false, reason: coverage.reason };
  // Split the text only for facts that cover the document.
  const pageTexts = typeof args.pageTexts === "function" ? args.pageTexts() : args.pageTexts;
  if (!pageTexts || pageTexts.length !== args.pageCount) return { ok: false, reason: "text-not-page-aligned" };
  const ocrPages = args.ocrPages ?? new Set<number>();
  const disagreement = dopplerFactsTextDisagreement(args.facts!, pageTexts, ocrPages);
  if (disagreement !== null) return { ok: false, reason: "words-disagree", page: disagreement };
  return { ok: true, checked: { facts: args.facts!, pageCount: args.pageCount, pageTexts, ocrPages } };
}

/** Characters of a page the text-layer check reads at most (page-image-evidence.ts reads the same share of a layer). */
const ASSESSED_PAGE_CHARS = 65_536;
/** Characters of a page the word and character counts read at most (shared `pageWordCount` reads as many). */
const COUNTED_PAGE_CHARS = 262_144;

/**
 * An extracted page as the text layer reads, for `assessTextLayer`: the converter's Markdown and HTML markup taken out
 * (comments, image links, tags, table pipes and separator rows, heading, list and quote markers, emphasis, the backslash
 * of an escaped mark). Only removes characters, so the punctuation share the check measures can only fall: a table or a
 * formula is never called symbol soup for its markup. Linear in the text.
 */
export function extractedPagePlainText(markdown: string, maxChars = ASSESSED_PAGE_CHARS): string {
  const bounded = markdown.length > maxChars ? markdown.slice(0, maxChars) : markdown;
  return bounded
    .replace(/<!--[^]*?(?:-->|$)/g, " ")
    .replace(/!?\[([^\]\n]{0,400})\]\([^)\n]{0,2000}\)/g, "$1 ")
    .replace(/<\/?[A-Za-z][^<>\n]{0,400}>/g, " ")
    // One run per line, then a look for the dash: overlapping runs around the dash are cubic in a long line of them.
    .replace(/^[ \t|:-]+$/gm, (line) => line.includes("-") ? " " : line)
    .replace(/^[ \t]{0,3}(?:#{1,6}|[-*+]|>)[ \t]+/gm, "")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/[|*_`]/g, " ");
}

/**
 * An OCR layer that reads as fragments: of at least `minTokens` tokens, fewer than `maxWordShare` are a run of three or
 * more letters and digits (a word, a part number) or a number. Measured 2026-12-21 over 588 extracted pages of public
 * benchmark PDFs with 20 or more tokens (contracts, filings, forms, scans with an OCR layer): readable pages hold 0.49 and
 * above, the one scan whose layer was written from the page turned upside down 0.24.
 */
export const FRAGMENTARY_OCR_LAYER = { minTokens: 20, maxWordShare: 0.35 } as const;
/** The text-layer reason of a scan's OCR layer that reads as fragments (`fragmentaryOcrLayer`). */
export const FRAGMENTARY_OCR_LAYER_REASON = "fragmentary-ocr-layer";
/** The text-layer reason of an upright scan's invisible OCR layer that is measurably corrupted or baseline-shattered. */
export const DEGRADED_OCR_LAYER_REASON = "degraded-ocr-layer";

const WORD_LIKE_TOKEN = /^[\p{P}\p{S}]*(?:[\p{L}\p{M}\p{N}]{3,}(?:-[\p{L}\p{M}\p{N}]+)*|\p{N}[\p{N}.,/:-]*)[\p{P}\p{S}]*$/u;
// Restricted strictly to alphabetic scripts (Latin/Cyrillic/Greek), fixed-width (zero {2,} repetition for strict O(N)),
// and excludes standard CJK/code punctuation (`,`, `;`, `·`, `<`, `>`, `\`).
const OCR_INTERNAL_PUNCT_NOISE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}][!~£^`|][\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]|[!~£^`|][!~£^`|][\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}][!~£^`|][!~£^`|]/u;
// Digit embedded inside a >= 4-letter lowercase word (`d1ilr`, `m1nifest`), excluding 3-char codes like `r0b`, `r1b`.
const OCR_INTERNAL_DIGIT_NOISE = /[a-z]{2}\d[a-z]|[a-z]\d[a-z]{2}/;
const MECHANICAL_SUSPECT_REASONS = new Set(["mojibake", "glyph-shift", "unmapped-glyphs-minor"]);
const CJK_OR_UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/**
 * Whether the text of a scan's OCR layer is fragments rather than words (`FRAGMENTARY_OCR_LAYER`): what an OCR engine
 * writes when it reads a page turned on its side or upside down, or a scan too poor for it. Scripts written without
 * spaces count as words (a run of three letters). `plain`: the page text without markup (`extractedPagePlainText`).
 */
export function fragmentaryOcrLayer(plain: string): boolean {
  const tokens = plain.split(/\s+/u).filter(Boolean);
  if (tokens.length < FRAGMENTARY_OCR_LAYER.minTokens) return false;
  const words = tokens.filter((token) => WORD_LIKE_TOKEN.test(token)).length;
  return words < tokens.length * FRAGMENTARY_OCR_LAYER.maxWordShare;
}

/**
 * Whether an invisible OCR text layer over a full-page scan is measurably degraded (mechanical corruption inside
 * alphabetic words, mechanical suspect signals, or severe baseline-shattered fragmentation corroborated by noise).
 * Only ever called when Doppler page facts prove `text.invisibleOverFullPageImage === true` (zero impact on born-digital PDFs).
 * Rollback: `DOCSLURP_AUTO_OCR_LAYER_SCAN_READER=off`.
 */
export function degradedInvisibleOcrLayer(
  rawPageMarkdown: string,
  plain: string,
  assessment: Pick<import("@docslurp/shared").TextLayerAssessment, "verdict" | "reasons">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.DOCSLURP_AUTO_OCR_LAYER_SCAN_READER?.trim().toLowerCase() === "off") return false;
  if (assessment.verdict === "suspect" && assessment.reasons.some((reason) => MECHANICAL_SUSPECT_REASONS.has(reason))) {
    return true;
  }
  const tokens = plain.split(/\s+/u).filter(Boolean);
  let noisy = 0;
  if (tokens.length >= 40) {
    for (const token of tokens) {
      if (token.includes("://") || token.includes("@")) continue;
      if (OCR_INTERNAL_PUNCT_NOISE.test(token) || OCR_INTERNAL_DIGIT_NOISE.test(token)) noisy += 1;
    }
    if (noisy >= 5 && noisy / tokens.length >= 0.015) return true;
  }
  // Severe baseline-shattered micro-paragraphs on spaced alphabetic scans, requiring corroborating OCR noise (>= 2)
  // so clean multi-entry directories and structured lists with zero glyph corruption never trigger.
  if (tokens.length >= 200 && noisy >= 2 && !CJK_OR_UNSPACED.test(plain)) {
    const sample = rawPageMarkdown.length > 65_536 ? rawPageMarkdown.slice(0, 65_536) : rawPageMarkdown;
    const blocks = sample.split(/\r?\n[ \t]*\r?\n/);
    let proseBlocks = 0;
    let shortBlocks = 0;
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed || /^<table\b|^\|/i.test(trimmed) || /^(?:[-*+•]|\d+[.)])\s/u.test(trimmed)) continue;
      proseBlocks += 1;
      const wordCount = trimmed.split(/\s+/u).filter(Boolean).length;
      if (wordCount <= 5) shortBlocks += 1;
    }
    if (proseBlocks >= 60 && shortBlocks / proseBlocks >= 0.45) {
      return true;
    }
  }
  return false;
}

/**
 * Broken ligatures: a font has a character map, but the map misses glyphs the page draws, so letters vanish from words that
 * otherwise read well ("connec on" for "connection"). Few enough that `assessTextLayer` calls the page readable. Measured
 * 2026-12-28 over 32,278 pages of 1,178 PDFs: 89 pages of 4 documents meet these limits.
 */
export const UNMAPPED_GLYPHS = { minGlyphs: 5, minRatio: 0.003 } as const;
/** The text-layer reason of a page with unmapped glyphs (`missesMappedGlyphs`). */
export const UNMAPPED_GLYPH_REASON = "unmapped-glyphs";

/**
 * Whether a page's fonts map most of their glyphs but miss `UNMAPPED_GLYPHS` or more of them. Not judged where a font has no
 * map at all (ornaments, index tabs) or the page holds math, whose glyphs often have no character; unknown math is not "none".
 */
function missesMappedGlyphs(page: DopplerPageFacts | undefined): boolean {
  const fonts = page?.fonts;
  const ratio = fonts?.unmappedGlyphRatio;
  if (!fonts || ratio === undefined || fonts.truncated || fonts.noToUnicode > 0 || page.mathBits !== 0) return false;
  return ratio >= UNMAPPED_GLYPHS.minRatio && Math.round(ratio * fonts.glyphCount) >= UNMAPPED_GLYPHS.minGlyphs;
}

/**
 * Pages whose extracted text is unreadable, by page number, with a `garbled` text-layer verdict:
 * - `assessTextLayer` says `garbled` (unmapped glyphs, symbol soup, or letters far outside their script's pairs). A font
 *   whose glyph codes map to the wrong characters extracts as such text although the page renders as prose, and nothing
 *   else in the facts shows it: its glyphs all have a Unicode value;
 * - a scan's invisible OCR layer (`text.invisibleOverFullPageImage`) that reads as fragments (`fragmentaryOcrLayer`);
 * - with `unmappedGlyphs`, a readable page whose fonts miss some of its letters (`missesMappedGlyphs`). Only for a run whose
 *   reader is a vision model: the OCR engine restores the letters but drops the page's headings, a worse page overall.
 *
 * Read from the extracted text because the facts carry no layer text, under three limits that keep a table, a formula or
 * OCR output from being called garbled:
 * - markup is taken out first (`extractedPagePlainText`);
 * - a page a model or the OCR engine read is skipped (its words came from the pixels, not the layer);
 * - a `suspect` layer is not reported: nothing here can cross-check it, and unverified suspicion never authorizes a read.
 */
export function garbledExtractedPages(
  pageTexts: readonly string[],
  ocrPages: ReadonlySet<number> = new Set(),
  facts?: DopplerPageFactsDocument,
  options: { unmappedGlyphs?: boolean } = {},
): Map<number, PageTextLayerEvidence> {
  const garbled = new Map<number, PageTextLayerEvidence>();
  for (const [index, text] of pageTexts.entries()) {
    const pageNumber = index + 1;
    if (ocrPages.has(pageNumber)) continue;
    const plain = extractedPagePlainText(text);
    const assessment = assessTextLayer(plain);
    if (assessment.verdict === "garbled") {
      garbled.set(pageNumber, { verdict: "garbled", reasons: assessment.reasons, source: "extracted" });
    } else if (facts?.pages.get(pageNumber)?.text?.invisibleOverFullPageImage === true && fragmentaryOcrLayer(plain)) {
      garbled.set(pageNumber, { verdict: "garbled", reasons: [FRAGMENTARY_OCR_LAYER_REASON], source: "extracted" });
    } else if (facts?.pages.get(pageNumber)?.text?.invisibleOverFullPageImage === true && degradedInvisibleOcrLayer(text, plain, assessment)) {
      garbled.set(pageNumber, { verdict: "garbled", reasons: [DEGRADED_OCR_LAYER_REASON], source: "extracted" });
    } else if (options.unmappedGlyphs && missesMappedGlyphs(facts?.pages.get(pageNumber))) {
      garbled.set(pageNumber, { verdict: "garbled", reasons: [UNMAPPED_GLYPH_REASON], source: "extracted" });
    }
  }
  return garbled;
}

/**
 * Page-image evidence for classify-route from facts that cover the document (`dopplerFactsCoverEvidence`), the same shape the
 * `pdfimages` probe writes: sparse pages (fewer than SPARSE_PAGE_WORDS words in the text layer by `layerWords`, invisible
 * OCR words included, as `pdftotext` reads them) with their significant, non-repeated image totals, and pages whose extracted text is
 * unreadable (`garbledExtractedPages`), sparse or not, with a `garbled` text-layer verdict. Null when the facts fail the
 * check (`checkDopplerFactsEvidence`), or when no page needs evidence (as the probe returns).
 */
export function pageImageEvidenceFromDopplerFacts(args: {
  facts: DopplerPageFactsDocument | undefined;
  pageCount: number;
  pageTexts: string[];
  ocrPages?: ReadonlySet<number>;
}): PageImageEvidence[] | null {
  const check = checkDopplerFactsEvidence(args);
  return check.ok ? pageImageEvidenceFromCheckedFacts(check.checked) : null;
}

/** pageImageEvidenceFromDopplerFacts for facts that already passed the check. `unmappedGlyphs`: see `garbledExtractedPages`. */
export function pageImageEvidenceFromCheckedFacts(checked: CheckedDopplerFacts, options: { unmappedGlyphs?: boolean } = {}): PageImageEvidence[] | null {
  const { facts, pageCount } = checked;
  const wordCounts = new Map([...facts.pages.values()].map((page) =>
    [page.page, layerWords(page, checked.pageTexts[page.page - 1], checked.ocrPages.has(page.page))]));
  const sparse = [...facts.pages.values()].filter((page) => wordCounts.get(page.page)! < SPARSE_PAGE_WORDS).map((page) => page.page);
  const garbled = garbledExtractedPages(checked.pageTexts, checked.ocrPages, facts, options);
  if (sparse.length === 0 && garbled.size === 0) return null;
  const evidencePages = [...new Set([...sparse, ...garbled.keys()])].sort((a, b) => a - b);
  // The probe's furniture rule and scope: significant placements only, over the pages it lists (the first 1,000, or up to the
  // last sparse page when that is later).
  const scope = Math.min(Math.max(evidencePages[evidencePages.length - 1]!, Math.min(pageCount, LISTING_SCOPE_PAGES)), pageCount);
  const repeated = repeatedSignificantObjects(facts, scope);
  const evidence = new Map<number, PageImageEvidence>();
  for (const pageNumber of evidencePages) {
    const page = facts.pages.get(pageNumber) as CoveredPage;
    const words = wordCounts.get(pageNumber)!;
    let imageCount = 0;
    let repeatedImageCount = 0;
    let coverage = 0;
    let largest = 0;
    let scanLike = 0;
    for (const item of page.images.items) {
      // Significant as the probe judges a listed image: readable size in pixels and a placed share of the page.
      const share = significantShare(item, page);
      if (share === null) continue;
      if (item.obj !== undefined && repeated.has(item.obj)) { repeatedImageCount += 1; continue; }
      imageCount += 1;
      coverage += share;
      largest = Math.max(largest, share);
      if (scanLikeItem(item)) scanLike += share;
    }
    evidence.set(pageNumber, {
      pageNumber,
      wordCount: words,
      imagesKnown: true,
      anyImageCount: page.images.items.length,
      repeatedImageCount,
      imageCount,
      imageCoverage: round(Math.min(1, coverage)),
      largestImageCoverage: round(Math.min(1, largest)),
      scanLikeImageCoverage: round(Math.min(1, scanLike)),
      // Facts never read an image stream: its stored size is unknown, never zero.
      embeddedImageBytes: null,
      ...(garbled.has(pageNumber) ? { textLayer: garbled.get(pageNumber)! } : {}),
    });
  }
  return [...evidence.values()].sort((a, b) => a.pageNumber - b.pageNumber);
}

/**
 * The ingest report's per-page source rows (document_page_facts word_count, image_count, text_bytes) from facts that cover the
 * document, as the probes' `pdftotext`/`pdfimages -list` rows would hold them. `textBytes` is 0 for a page with no text
 * layer; otherwise the whitespace-collapsed bytes of the extracted page (the facts count characters, never bytes), or null
 * when the extraction read nothing from a page the facts say has text. Empty when the facts disagree with the extracted text
 * (`dopplerFactsTextDisagreement`).
 * `imageCount` counts images as `pdfimages -list` lists `image` rows: every drawn image, masks and stencils left out.
 * Rows stop at PAGE_FACTS_MAX_PAGES, the table's ceiling per document (the probes stop earlier, at
 * WORKER_PAGE_FACTS_MAX_PAGES, because each page costs them a command; facts cost nothing more per page). Empty when the
 * facts fail the check (`checkDopplerFactsEvidence`).
 */
export function pageFactRowsFromDopplerFacts(args: {
  facts: DopplerPageFactsDocument | undefined;
  pageCount: number;
  pageTexts: string[];
  ocrPages?: ReadonlySet<number>;
  documentId: string;
  runId: string;
}): PageFactUpsert[] {
  const check = checkDopplerFactsEvidence(args);
  return check.ok ? pageFactRowsFromCheckedFacts(check.checked, args) : [];
}

/** pageFactRowsFromDopplerFacts for facts that already passed the check. */
export function pageFactRowsFromCheckedFacts(checked: CheckedDopplerFacts, ids: { documentId: string; runId: string }): PageFactUpsert[] {
  const { facts, pageCount, pageTexts, ocrPages } = checked;
  const rows: PageFactUpsert[] = [];
  for (let pageNumber = 1; pageNumber <= Math.min(pageCount, PAGE_FACTS_MAX_PAGES); pageNumber += 1) {
    const page = facts.pages.get(pageNumber) as CoveredPage;
    rows.push({
      documentId: ids.documentId,
      runId: ids.runId,
      pageNumber,
      // A page a model read holds OCR text, not its layer: its layer size is unknown.
      textBytes: page.text.charCount === 0 ? 0 : ocrPages.has(pageNumber) ? null : plainTextBytes(pageTexts[pageNumber - 1] ?? "") || null,
      wordCount: layerWords(page, pageTexts[pageNumber - 1], ocrPages.has(pageNumber)),
      imageCount: page.images.items.filter((item) => !item.imageMask).length,
      factsSource: DOPPLER_FACTS_EVIDENCE_SOURCE,
    });
  }
  return rows;
}
