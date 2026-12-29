import { decidePageRaster } from "@docslurp/shared";
import { describe, expect, it } from "vitest";

import {
  DEGRADED_OCR_LAYER_REASON, FRAGMENTARY_OCR_LAYER_REASON, UNMAPPED_GLYPH_REASON, degradedInvisibleOcrLayer, dopplerFactsCoverEvidence, dopplerFactsTextDisagreement, extractedPagePlainText, fragmentaryOcrLayer,
  garbledExtractedPages, pageFactRowsFromDopplerFacts, pageImageEvidenceFromDopplerFacts,
} from "./doppler-page-facts-evidence.js";
import { DOPPLER_MATH_FLAGS, dopplerFlagBit } from "./doppler-encoding-facts.js";
import { parseDopplerPageFacts, type DopplerPageFactsDocument } from "./doppler-page-facts.js";
import { buildPageImageEvidence, findSparsePages, summarizeImageListing } from "./page-image-evidence.js";
import { buildPdfPageFacts } from "../pipeline/page-facts.js";
import { docLine, jsonl, runLine, scanPage, textPage } from "../test/doppler-page-facts-fixture.js";

const LETTER = { widthPt: 612, heightPt: 792, rotation: 0, userUnit: 1 };

/** One drawn image: the facts item and the `pdfimages -list` row a probe of the same page would print. */
interface Drawn { px: [number, number]; dpi: number; bbox: [number, number, number, number]; obj?: number; filter?: string; mask?: boolean }

function item(index: number, image: Drawn): Record<string, unknown> {
  const [x0, y0, x1, y1] = image.bbox;
  return {
    index, bbox: image.bbox, coverage: Math.min(1, ((x1 - x0) * (y1 - y0)) / (612 * 792)), px: image.px, dpi: [image.dpi, image.dpi],
    filter: image.filter ?? "flate", bpc: 8, colorSpace: "rgb", imageMask: image.mask === true, softMask: false, mask: false, decode: false,
    inline: image.obj === undefined, ...(image.obj !== undefined ? { obj: image.obj } : {}), copy: "render",
  };
}

function listingRow(page: number, num: number, image: Drawn): string {
  const type = image.mask ? "stencil" : "image";
  const [obj, id] = image.obj === undefined ? ["0", "0"] : [String(image.obj), "0"];
  return `${page} ${num} ${type} ${image.px[0]} ${image.px[1]} rgb 3 8 image no ${obj} ${id} ${image.dpi} ${image.dpi} 10.0K 1.0%`;
}

/** A page with `words` words of text layer (visible) and the given images. */
function page(number: number, words: number, images: Drawn[]): Record<string, unknown> {
  const base = textPage(number);
  const items = images.map((image, i) => item(i + 1, image));
  const coverage = Math.min(1, items.reduce((sum, entry) => sum + (entry.coverage as number), 0));
  return {
    ...base, geometry: LETTER,
    text: { ...(base.text as object), charCount: words * 6, visibleCharCount: words * 6, wordCount: words, visibleWordCount: words, textLayer: words > 0 ? "visible" : "none" },
    images: {
      imageCount: items.length, imageCoverage: coverage, largestImageCoverage: Math.max(0, ...items.map((entry) => entry.coverage as number)),
      fullPageImage: false, scan: "none", maskCount: 0, inlineCount: 0, items, itemsTruncated: false, truncated: false,
    },
  };
}

function parse(lines: Array<Record<string, unknown> | string>, pageCount: number): DopplerPageFactsDocument {
  const parsed = parseDopplerPageFacts(jsonl(lines), { pageCount });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.facts;
}

// A logo on every page (furniture), a full-page scan, a tiled scan, an image too small in pixels to read, a stencil mask just
// under the significant share (96 x 96 pt, 1.9% of the page).
const LOGO: Drawn = { px: [600, 300], dpi: 300, bbox: [36, 36, 180, 108], obj: 42 };
const SCAN: Drawn = { px: [2550, 3300], dpi: 300, bbox: [0, 0, 612, 792], obj: 7, filter: "ccitt" };
const TILE_TOP: Drawn = { px: [2550, 1650], dpi: 300, bbox: [0, 396, 612, 792], obj: 8 };
const TILE_BOTTOM: Drawn = { px: [2550, 1650], dpi: 300, bbox: [0, 0, 612, 396], obj: 9 };
const TINY: Drawn = { px: [20, 20], dpi: 2, bbox: [0, 0, 612, 792] };
const STENCIL: Drawn = { px: [400, 400], dpi: 300, bbox: [100, 100, 196, 196], obj: 11, mask: true };
const DOC: Array<[number, Drawn[]]> = [[410, [LOGO]], [0, [LOGO, SCAN]], [420, [LOGO]], [0, [LOGO, TILE_TOP, TILE_BOTTOM, STENCIL]], [3, [LOGO, TINY]]];

describe("Doppler page facts as page-image evidence", () => {
  const facts = parse([docLine({ pageCount: 5 }), ...DOC.map(([words, images], i) => page(i + 1, words, images)), runLine({ pagesEmitted: 5 })], 5);
  const pageTexts = DOC.map(([words]) => Array.from({ length: words }, (_, i) => `word${i}`).join(" "));

  it("matches what the pdfimages probe derives from the same pages (sparse pages, significance, furniture, coverage)", () => {
    const listing = ["page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio", "-".repeat(90),
      ...DOC.flatMap(([, images], i) => images.map((image, n) => listingRow(i + 1, n, image)))].join("\n");
    const areas = new Map(DOC.map((_, i) => [i + 1, 612 * 792]));
    const probe = buildPageImageEvidence({ sparsePages: findSparsePages(pageTexts), listing: summarizeImageListing(listing, { pageAreas: areas, pagesInScope: 5 }) });
    const fromFacts = pageImageEvidenceFromDopplerFacts({ facts, pageCount: 5, pageTexts });
    const shape = (pages: Array<Record<string, unknown>> | null) => (pages ?? []).map(({ pageNumber, wordCount, imageCount, imageCoverage, largestImageCoverage, repeatedImageCount, imagesKnown }) =>
      ({ pageNumber, wordCount, imageCount, imageCoverage, largestImageCoverage, repeatedImageCount, imagesKnown }));
    expect(shape(fromFacts as never)).toEqual(shape(probe as never));
    expect(shape(fromFacts as never)).toEqual([
      { pageNumber: 2, wordCount: 0, imageCount: 1, imageCoverage: 1, largestImageCoverage: 1, repeatedImageCount: 1, imagesKnown: true },
      { pageNumber: 4, wordCount: 0, imageCount: 2, imageCoverage: 1, largestImageCoverage: 0.5, repeatedImageCount: 1, imagesKnown: true },
      { pageNumber: 5, wordCount: 3, imageCount: 0, imageCoverage: 0, largestImageCoverage: 0, repeatedImageCount: 1, imagesKnown: true },
    ]);
  });

  it("matches the probe's per-page ingest-report image counts (image rows only) and never invents a text size", () => {
    const listing = DOC.flatMap(([, images], i) => images.map((image, n) => listingRow(i + 1, n, image))).join("\n");
    const probe = buildPdfPageFacts({ documentId: "d", runId: "r", pageCount: 5, pageText: null, imagesList: listing });
    const rows = pageFactRowsFromDopplerFacts({ facts, pageCount: 5, pageTexts, documentId: "d", runId: "r" });
    expect(rows.map((row) => row.imageCount)).toEqual(probe.map((row) => row.imageCount));
    // Text bytes: 0 without a text layer, else the extracted page's (whitespace-collapsed) bytes, never a size from facts.
    expect(rows.map((row) => [row.wordCount, row.textBytes])).toEqual([[410, pageTexts[0]!.length], [0, 0], [420, pageTexts[2]!.length], [0, 0], [3, pageTexts[4]!.length]]);
  });

  it("routes the scans to a read and the text pages to native text, as the probe's evidence would", () => {
    const pages = new Map((pageImageEvidenceFromDopplerFacts({ facts, pageCount: 5, pageTexts }) ?? []).map((entry) => [entry.pageNumber, entry]));
    const decide = (n: number) => {
      const entry = pages.get(n);
      return decidePageRaster({ nativeWords: entry?.wordCount ?? DOC[n - 1]![0], images: entry ? { count: entry.imageCount, coverage: entry.imageCoverage, largestCoverage: entry.largestImageCoverage } : null });
    };
    expect([1, 2, 3, 4, 5].map((n) => [decide(n).read, decide(n).kind])).toEqual([
      [false, "native-text"], [true, "raster"], [false, "native-text"], [true, "raster"], [false, "native-text"],
    ]);
  });

  it("refuses facts that do not cover every page of the host's count, naming why", () => {
    expect(dopplerFactsCoverEvidence(undefined, 5)).toEqual({ covered: false, reason: "no-facts" });
    // Bounded by another count than the host's now says: never trusted for this document.
    expect(dopplerFactsCoverEvidence(facts, 6)).toEqual({ covered: false, reason: "page-count-mismatch" });
    expect(dopplerFactsCoverEvidence(facts, 0)).toEqual({ covered: false, reason: "page-count" });
    expect(dopplerFactsCoverEvidence(facts, 5)).toEqual({ covered: true, pages: 5 });
    const truncated = parse([docLine({ pageCount: 2 }), page(1, 0, [SCAN]), { ...page(2, 0, [SCAN]), images: { ...(page(2, 0, [SCAN]).images as object), truncated: true } }, runLine({ pagesEmitted: 2 })], 2);
    expect(dopplerFactsCoverEvidence(truncated, 2)).toEqual({ covered: false, reason: "images-family-incomplete" });
    // Fewer items than the image count says: the list is not complete.
    const short = parse([docLine({ pageCount: 1 }), { ...page(1, 0, [SCAN]), images: { ...(page(1, 0, [SCAN]).images as object), imageCount: 2 } }, runLine({ pagesEmitted: 1 })], 1);
    expect(dopplerFactsCoverEvidence(short, 1)).toEqual({ covered: false, reason: "images-family-incomplete" });
    expect(pageImageEvidenceFromDopplerFacts({ facts: truncated, pageCount: 2, pageTexts: ["", ""] })).toBeNull();
    expect(pageFactRowsFromDopplerFacts({ facts: truncated, pageCount: 2, pageTexts: ["", ""], documentId: "d", runId: "r" })).toEqual([]);
    const noGeometry = parse([docLine({ pageCount: 1 }), (() => { const p = page(1, 0, [SCAN]); delete p.geometry; return p; })(), runLine({ pagesEmitted: 1 })], 1);
    expect(dopplerFactsCoverEvidence(noGeometry, 1)).toEqual({ covered: false, reason: "geometry-missing" });
    // Text that does not line up with the page count builds no evidence.
    expect(pageImageEvidenceFromDopplerFacts({ facts, pageCount: 5, pageTexts: ["one"] })).toBeNull();
  });

  it("gives nothing for a clean born-digital document", () => {
    const clean = parse([docLine({ pageCount: 2 }), textPage(1), scanPage(2), runLine({ pagesEmitted: 2 })], 2);
    expect(pageImageEvidenceFromDopplerFacts({ facts: clean, pageCount: 2, pageTexts: ["Plain readable words here", "More readable words"] })).toBeNull();
  });

  describe("unreadable extracted text", () => {
    // MVIDIA handbook prose, and the same prose as a font whose glyph codes map 29 code points low extracts it
    // ("Code" reads "&RGH"): every glyph has a Unicode value, so no font fact shows it.
    const CLAUSE = "Section 4.2 of the MVIDIA handbook requires every bulk order of graphics processors and leather jackets to carry " +
      "a shipping manifest signed by the export desk before the pallets leave the warehouse. The employee who signs the manifest " +
      "confirms that the destination appears on the approved list and that the declared quantity matches the purchase order. ";
    const PROSE = CLAUSE.repeat(3);
    const shifted = (text: string) => Array.from(text, (char) => char === " " ? " " : String.fromCodePoint(char.codePointAt(0)! - 29)).join("");
    const one = (pageFacts: Record<string, unknown>) => parse([docLine({ pageCount: 1 }), pageFacts, runLine({ pagesEmitted: 1 })], 1);
    const build = (pageFacts: Record<string, unknown>, text: string, ocrPages?: ReadonlySet<number>) =>
      pageImageEvidenceFromDopplerFacts({ facts: one(pageFacts), pageCount: 1, pageTexts: [text], ...(ocrPages ? { ocrPages } : {}) });

    it("reports a page of shifted glyph codes as garbled, though it is not sparse, and routing reads it", () => {
      const evidence = build(page(1, 410, []), `# ${shifted(PROSE)}`);
      expect(evidence).toEqual([expect.objectContaining({ pageNumber: 1, wordCount: 410, textLayer: { verdict: "garbled", reasons: ["implausible-letter-pairs"], source: "extracted" } })]);
      const decision = decidePageRaster({ nativeWords: 410, images: { count: 0, coverage: 0, largestCoverage: 0 }, textLayer: evidence![0]!.textLayer! });
      expect(decision).toMatchObject({ read: true, kind: "garbled-text-layer" });
      // The same page as it should extract: no evidence at all.
      expect(build(page(1, 410, []), `# ${PROSE}`)).toBeNull();
    });

    it("reports symbol soup and unmapped glyphs", () => {
      const soup = Array.from({ length: 120 }, (_, i) => "!\"#$%&'()*+,-./:;<=>?@"[i % 22]).join(" ");
      expect(build(page(1, 410, []), soup)?.[0]?.textLayer).toMatchObject({ verdict: "garbled", reasons: ["symbol-soup"] });
      expect(build(page(1, 410, []), "\uFFFD".repeat(400))?.[0]?.textLayer).toMatchObject({ verdict: "garbled", reasons: ["unmapped-glyphs"] });
    });

    it("never judges a page a model or the OCR engine read", () => {
      expect(build(page(1, 410, []), shifted(PROSE), new Set([1]))).toBeNull();
    });

    it("does not call tables, numbers, formulas or code garbled for their markup", () => {
      const row = (cells: string[]) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
      const html = `<table>\n<tbody>\n${Array.from({ length: 30 }, (_, i) => row([`(${i},204.50)`, `$${i}8,113.07`, `${i}.4%`, `-`])).join("\n")}\n</tbody>\n</table>`;
      const pipes = ["| Item | Qty | Unit | Total |", "| --- | ---: | :---: | --- |",
        ...Array.from({ length: 30 }, (_, i) => `| GPU-${i} | ${i + 1} | $1,499.00 | $${(i + 1) * 1499}.00 |`)].join("\n");
      const formulas = Array.from({ length: 30 }, (_, i) => `$$ x\\_{${i}} = \\frac{-b \\pm \\sqrt{b^{2} - 4ac}}{2a} $$`).join("\n\n");
      const code = Array.from({ length: 30 }, (_, i) => `    if (order[${i}].qty >= 4 && !manifest?.signed) { throw new Error(\`hold #${i}\`); }`).join("\n");
      for (const text of [html, pipes, formulas, code]) {
        expect(garbledExtractedPages([text]).size).toBe(0);
        expect(build(page(1, 410, []), text)).toBeNull();
      }
    });

    it("takes markup out of the text it judges, and only removes characters", () => {
      expect(extractedPagePlainText("## Title\n\n- one\n> two\n\n| a | b |\n| --- | ---: |\n| 1 | 2 |\n\n<td colspan=\"2\">x</td> ![logo](a.png) [link](https://docslurp.io) **bold** 3ROLF\\\\ <!-- note -->")
        .replace(/\s+/g, " ").trim()).toBe("Title one two a b 1 2 x logo link bold 3ROLF\\");
      const hostile = `${"<".repeat(50_000)}${"[".repeat(50_000)}${"<!--".repeat(20_000)}`;
      const started = Date.now();
      expect(extractedPagePlainText(hostile).length).toBeLessThanOrEqual(65_536);
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("reports a scan's OCR layer that reads as fragments, and only on such a scan", () => {
      // What an OCR engine wrote from a slide turned upside down: stray letters and marks, hardly a word.
      const fragments = "Iii.. 0 .5 ..Q ·- +... 0 oO u 0 a t'I - ts 0 1 ...C o' E t:: t'I g QJ QJ E §N) a Mu c! e llliiiiiiii .f t:: ' .. ~· ·-e 08 t:: ' •• Lu N) t";
      expect(fragmentaryOcrLayer(fragments)).toBe(true);
      expect(fragmentaryOcrLayer(PROSE)).toBe(false);
      // Too few tokens to judge, numbers, and a script written without spaces are not fragments.
      expect(fragmentaryOcrLayer("a b c d e f")).toBe(false);
      // Part numbers and order lines are words: letters and digits together, hyphenated or not.
      expect(fragmentaryOcrLayer(Array.from({ length: 40 }, (_, i) => `RTX${i} GPU-40${i} x${i + 100}`).join(" "))).toBe(false);
      expect(fragmentaryOcrLayer(Array.from({ length: 40 }, (_, i) => `${i}.50`).join(" "))).toBe(false);
      expect(fragmentaryOcrLayer(Array.from({ length: 40 }, () => "出口管制 适用于 云销售").join(" "))).toBe(false);
      const layered = scanPage(1, { geometry: LETTER });
      const evidence = build(layered, fragments);
      expect(evidence?.[0]).toMatchObject({ pageNumber: 1, wordCount: 300, largestImageCoverage: 1, textLayer: { verdict: "garbled", reasons: [FRAGMENTARY_OCR_LAYER_REASON], source: "extracted" } });
      // The same scan with a readable layer, and the same fragments on a born-digital page (a chart's axis labels): nothing.
      expect(build(layered, PROSE)).toBeNull();
      expect(build(page(1, 410, []), fragments)).toBeNull();
    });
  });

  it("measures the share of a sparse page its scan-like images cover (bilevel, stencil, fax, ink-like), not photographs", () => {
    const LEFT: Drawn = { px: [2273, 3300], dpi: 350, bbox: [30, 60, 290, 760], obj: 9, mask: true };
    const RIGHT: Drawn = { px: [2273, 3300], dpi: 350, bbox: [322, 60, 582, 760], obj: 14, mask: true };
    const PHOTO: Drawn = { px: [1600, 1200], dpi: 200, bbox: [30, 60, 582, 500], obj: 15 };
    const one = (images: Drawn[]) => pageImageEvidenceFromDopplerFacts({
      facts: parse([docLine({ pageCount: 1 }), page(1, 25, images), runLine({ pagesEmitted: 1 })], 1), pageCount: 1, pageTexts: ["Part 6 Financial data"],
    })![0]!;
    const spread = one([LEFT, RIGHT]);
    expect(spread).toMatchObject({ wordCount: 25, imageCount: 2, imageCoverage: 0.751, largestImageCoverage: 0.3755, scanLikeImageCoverage: 0.751 });
    expect(decidePageRaster({ nativeWords: spread.wordCount, images: { count: spread.imageCount, coverage: spread.imageCoverage, largestCoverage: spread.largestImageCoverage, scanLikeCoverage: spread.scanLikeImageCoverage } }))
      .toMatchObject({ read: true, kind: "raster", signals: ["ocr-authorized:scan-images-with-sparse-text"] });
    const photo = one([PHOTO]);
    expect(photo.scanLikeImageCoverage).toBe(0);
    expect(decidePageRaster({ nativeWords: 25, images: { count: 1, coverage: photo.imageCoverage, largestCoverage: photo.largestImageCoverage, scanLikeCoverage: 0 } })).toMatchObject({ read: false });
  });

  it("counts furniture as the probe does: significant placements only (a small icon elsewhere does not make a scan furniture)", () => {
    const ICON: Drawn = { px: [40, 40], dpi: 300, bbox: [10, 10, 20, 20], obj: 9 };
    const FULL: Drawn = { ...SCAN, obj: 9 };
    const doc: Array<[number, Drawn[]]> = [[400, [ICON]], [400, [ICON]], [400, [ICON]], [400, [ICON]], [0, [FULL]]];
    const f = parse([docLine({ pageCount: 5 }), ...doc.map(([words, images], i) => page(i + 1, words, images)), runLine({ pagesEmitted: 5 })], 5);
    const texts = doc.map(([words]) => Array.from({ length: words }, (_, i) => `w${i}`).join(" "));
    const listing = doc.flatMap(([, images], i) => images.map((image, n) => listingRow(i + 1, n, image))).join("\n");
    const probe = buildPageImageEvidence({ sparsePages: findSparsePages(texts), listing: summarizeImageListing(listing, { pageAreas: new Map(), defaultPageArea: 612 * 792, pagesInScope: 5 }) });
    const fromFacts = pageImageEvidenceFromDopplerFacts({ facts: f, pageCount: 5, pageTexts: texts });
    expect(fromFacts?.map(({ pageNumber, imageCount, repeatedImageCount, largestImageCoverage }) => ({ pageNumber, imageCount, repeatedImageCount, largestImageCoverage })))
      .toEqual(probe.map(({ pageNumber, imageCount, repeatedImageCount, largestImageCoverage }) => ({ pageNumber, imageCount, repeatedImageCount, largestImageCoverage })));
    expect(fromFacts?.[0]).toMatchObject({ pageNumber: 5, imageCount: 1, repeatedImageCount: 0, largestImageCoverage: 1 });
  });

  it("refuses facts that call a page sparse while the extraction read it as text (not OCR), and builds nothing from them", () => {
    // Facts claim page 1 has no words and a full-page image; the extraction read 40 words of text from it.
    const forged = parse([docLine({ pageCount: 2 }), page(1, 0, [SCAN]), page(2, 0, [SCAN]), runLine({ pagesEmitted: 2 })], 2);
    const texts = [Array.from({ length: 40 }, (_, i) => `word${i}`).join(" "), ""];
    expect(dopplerFactsTextDisagreement(forged, texts)).toBe(1);
    expect(pageImageEvidenceFromDopplerFacts({ facts: forged, pageCount: 2, pageTexts: texts })).toBeNull();
    expect(pageFactRowsFromDopplerFacts({ facts: forged, pageCount: 2, pageTexts: texts, documentId: "d", runId: "r" })).toEqual([]);
    // A page the provider OCR'd has words from its pixels, not its layer: that is agreement, as the probe reads it.
    expect(dopplerFactsTextDisagreement(forged, texts, new Set([1]))).toBeNull();
    expect(pageImageEvidenceFromDopplerFacts({ facts: forged, pageCount: 2, pageTexts: texts, ocrPages: new Set([1]) })?.map((p) => p.pageNumber)).toEqual([1, 2]);
    // ...and its row's text size is unknown (the extracted text is OCR output, not the layer).
    const withText = parse([docLine({ pageCount: 2 }), page(1, 5, [SCAN]), page(2, 0, [SCAN]), runLine({ pagesEmitted: 2 })], 2);
    expect(pageFactRowsFromDopplerFacts({ facts: withText, pageCount: 2, pageTexts: texts, ocrPages: new Set([1]), documentId: "d", runId: "r" })[0]).toMatchObject({ textBytes: null });
  });

  describe("a page the two word counters place on either side of the sparse line", () => {
    /** One page of facts with the given counts, and a page-sized scan-like image. */
    const counted = (words: number, chars: number, images: Drawn[] = []) => {
      const base = page(1, words, images);
      return parse([docLine({ pageCount: 1 }), { ...base, text: { ...(base.text as object), charCount: chars, visibleCharCount: chars } }, runLine({ pagesEmitted: 1 })], 1);
    };
    const visible = (text: string) => text.replace(/\s+/gu, "").length;

    it("accepts it when the characters agree: 28 whitespace words, 32 once dates split at the slash", () => {
      const text = [...Array.from({ length: 24 }, (_, i) => `item${i}`), "2024/25", "2025/26", "2026/27", "2027/28"].join(" ");
      const facts = counted(28, visible(text), [SCAN]);
      expect(dopplerFactsTextDisagreement(facts, [text])).toBeNull();
      // The extraction's count decides, as it does for a probed page: 32 words is a text page, so its scan is not read.
      expect(pageImageEvidenceFromDopplerFacts({ facts, pageCount: 1, pageTexts: [text] })).toBeNull();
      expect(pageFactRowsFromDopplerFacts({ facts, pageCount: 1, pageTexts: [text], documentId: "d", runId: "r" })).toHaveLength(1);
    });

    it("never counts the converter's markup or entities as text", () => {
      const cells = Array.from({ length: 12 }, (_, i) => `<tr><td colspan="2">R&amp;D${i}</td></tr>`).join("\n");
      const facts = counted(12, 12 * 5, [SCAN]);
      expect(dopplerFactsTextDisagreement(facts, [`<table>\n${cells}\n</table>`])).toBeNull();
      // Still a sparse page, with the facts' own count.
      expect(pageImageEvidenceFromDopplerFacts({ facts, pageCount: 1, pageTexts: [`<table>\n${cells}\n</table>`] })?.[0]?.wordCount).toBeLessThan(30);
    });

    it("accepts a page of a script written without spaces as a text page", () => {
      const text = "出口管理規則は雲販売にも適用されますか".repeat(8);
      const facts = counted(1, visible(text), [SCAN]);
      expect(dopplerFactsTextDisagreement(facts, [text])).toBeNull();
      expect(pageImageEvidenceFromDopplerFacts({ facts, pageCount: 1, pageTexts: [text] })).toBeNull();
    });

    it("keeps a page without a text layer at zero words, whatever placeholders the converter wrote", () => {
      const HALF: Drawn = { px: [1600, 1200], dpi: 200, bbox: [0, 0, 612, 317], obj: 15 };
      const text = Array.from({ length: 11 }, (_, i) => `![Figure number ${i}](doppler-image:p1.${i})`).join("\n");
      const [none] = pageImageEvidenceFromDopplerFacts({ facts: counted(0, 0, [HALF]), pageCount: 1, pageTexts: [text] })!;
      expect(none!.wordCount).toBe(0);
      expect(decidePageRaster({ nativeWords: 0, images: { count: 1, coverage: none!.imageCoverage, largestCoverage: none!.largestImageCoverage } }).read).toBe(true);
      // Alt text never adds to the words of a page that has a few of its own.
      expect(pageImageEvidenceFromDopplerFacts({ facts: counted(2, 9, [HALF]), pageCount: 1, pageTexts: [`Page 4 of\n${text}`] })![0]!.wordCount).toBe(2);
    });

    it("counts a long page past the part the quality check reads", () => {
      const text = `${" ".repeat(70_000)}${Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ")}`;
      expect(dopplerFactsTextDisagreement(counted(5, 30, [SCAN]), [text])).toBe(1);
    });

    it("takes separator rows out in linear time", () => {
      expect(extractedPagePlainText("| a | b |\n|:---|---:|\n| c | |\n ---\n| |").split(/\s+/).filter(Boolean)).toEqual(["a", "b", "c"]);
      const hostile = `${" ".repeat(30_000)}${"-".repeat(30_000)}x`;
      const started = performance.now();
      extractedPagePlainText(hostile);
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it("refuses it when the extraction holds clearly more characters than the facts count", () => {
      const text = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
      expect(dopplerFactsTextDisagreement(counted(20, 100, [SCAN]), [text])).toBe(1);
      expect(dopplerFactsTextDisagreement(counted(29, visible(text), [SCAN]), [text])).toBeNull();
    });
  });

  describe("unmapped glyphs in an otherwise readable page", () => {
    const text = Array.from({ length: 200 }, (_, i) => `connec on${i}`).join(" ");
    const glyphs = (fonts: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const base = page(1, 400, []);
      return parse([docLine({ pageCount: 1 }), { ...base, mathBits: 0, tableBits: 0, encodingCounts: 0, fonts: { ...(textPage().fonts as object), glyphCount: 2000, ...fonts }, ...extra }, runLine({ pagesEmitted: 1 })], 1);
    };
    const verdict = (facts: DopplerPageFactsDocument, unmappedGlyphs = true, ocrPages = new Set<number>()) =>
      garbledExtractedPages([text], ocrPages, facts, { unmappedGlyphs }).get(1);

    it("calls the page garbled when its fonts have character maps that miss glyphs it draws", () => {
      expect(verdict(glyphs({ unmappedGlyphRatio: 0.0113 }))).toEqual({ verdict: "garbled", reasons: [UNMAPPED_GLYPH_REASON], source: "extracted" });
    });

    it("only where the caller asks for it, and never for a page already read from its pixels", () => {
      const facts = glyphs({ unmappedGlyphRatio: 0.0113 });
      expect(garbledExtractedPages([text], new Set(), facts).size).toBe(0);
      expect(verdict(facts, false)).toBeUndefined();
      expect(verdict(facts, true, new Set([1]))).toBeUndefined();
      expect(pageImageEvidenceFromDopplerFacts({ facts, pageCount: 1, pageTexts: [text] })).toBeNull();
    });

    it("leaves a few stray glyphs, a font with no map at all (ornaments, tabs) and math alone", () => {
      expect(verdict(glyphs({ unmappedGlyphRatio: 0.0015 }))).toBeUndefined();
      expect(verdict(glyphs({ unmappedGlyphRatio: 0.0113, noToUnicode: 1 }))).toBeUndefined();
      expect(verdict(glyphs({ unmappedGlyphRatio: 0.0113 }, { mathBits: dopplerFlagBit(DOPPLER_MATH_FLAGS, "type3-bitmap-font") }))).toBeUndefined();
      // Unknown math flags (an older Doppler, or words that did not validate) are not "no math".
      expect(verdict(glyphs({ unmappedGlyphRatio: 0.0113 }, { mathBits: undefined, tableBits: undefined, encodingCounts: undefined }))).toBeUndefined();
      expect(verdict(glyphs({ unmappedGlyphRatio: 0 }))).toBeUndefined();
    });
  });

  it("flags degraded or baseline-shattered invisible OCR layers over scans while keeping clean searchable PDFs, CJK scans, directories and born-digital pages untouched", () => {
    const noisy = "The MVIDIA shipm!nt of leath~r jack^ts rrnmin£ in the war`house d1ilr export clea~ance " +
      "requires careful customs verification across every single container pallet before departure from port. " +
      "Every regional warehouse officer signs the manifest ledger and verifies all serial plates and bills of lading prior to container sealing.";
    const clean = "The MVIDIA shipment of leather jackets remaining in the warehouse under export clearance " +
      "requires careful customs verification across every single container pallet before departure from port. " +
      "Every regional warehouse officer signs the manifest ledger and verifies all serial plates and bills of lading prior to container sealing.";
    const scanInvisible = parse([docLine({ pageCount: 1 }), scanPage(1, { geometry: LETTER }), runLine({ pagesEmitted: 1 })], 1);
    const bornDigital = parse([docLine({ pageCount: 1 }), page(1, 45, []), runLine({ pagesEmitted: 1 })], 1);

    expect(garbledExtractedPages([noisy], new Set(), scanInvisible).get(1)).toEqual({
      verdict: "garbled", reasons: [DEGRADED_OCR_LAYER_REASON], source: "extracted",
    });
    expect(garbledExtractedPages([clean], new Set(), scanInvisible).size).toBe(0);
    // Born-digital pages never enter the invisible-OCR-layer branch.
    expect(garbledExtractedPages([noisy], new Set(), bornDigital).size).toBe(0);

    // Baseline-shattered invisible OCR layer (>= 80 micro-paragraphs, >= 60% <= 4 words, >= 220 words, corroborated by >= 2 noise tokens).
    const shattered = Array.from({ length: 85 }, (_, i) => i < 3 ? `sh!rt l1ne ${i}` : `short line ${i}`).join("\n\n");
    expect(degradedInvisibleOcrLayer(shattered, extractedPagePlainText(shattered), { verdict: "ok", reasons: [] })).toBe(true);
    expect(degradedInvisibleOcrLayer(shattered, extractedPagePlainText(shattered), { verdict: "ok", reasons: [] }, { DOCSLURP_AUTO_OCR_LAYER_SCAN_READER: "off" })).toBe(false);
    expect(degradedInvisibleOcrLayer(clean, extractedPagePlainText(clean), { verdict: "ok", reasons: [] })).toBe(false);

    // Clean 85-entry directory (even with 3-char room codes like r0b/r1b) and CJK invisible OCR layers stay untouched.
    const directory = Array.from({ length: 85 }, (_, i) => i < 2 ? `Dept ${i} Room r${i}b` : `Dept ${i} Room ${100 + i}`).join("\n\n");
    expect(degradedInvisibleOcrLayer(directory, extractedPagePlainText(directory), { verdict: "ok", reasons: [] })).toBe(false);
    const cjk = "出口管理規則は雲販売にも適用されますか。".repeat(30);
    expect(degradedInvisibleOcrLayer(cjk, extractedPagePlainText(cjk), { verdict: "ok", reasons: [] })).toBe(false);

    // Adversarial scaling: 64 KiB repeated noise symbols runs in linear time (< 50 ms).
    const hostile = `${"~".repeat(60_000)} ${"word ".repeat(50)}`;
    const t0 = performance.now();
    degradedInvisibleOcrLayer(hostile, hostile, { verdict: "ok", reasons: [] });
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("never counts more of the page than an image's own box covers (a forged coverage on a small box)", () => {
    const small = { ...item(1, { px: [2000, 2000], dpi: 300, bbox: [0, 0, 20, 20], obj: 5 }), coverage: 1 };
    const forged = parse([docLine({ pageCount: 1 }), { ...page(1, 0, []), images: { imageCount: 1, imageCoverage: 1, largestImageCoverage: 1, fullPageImage: true, scan: "single", items: [small], itemsTruncated: false, truncated: false } }, runLine({ pagesEmitted: 1 })], 1);
    const [evidence] = pageImageEvidenceFromDopplerFacts({ facts: forged, pageCount: 1, pageTexts: [""] }) ?? [];
    expect(evidence).toMatchObject({ pageNumber: 1, imageCount: 0, imageCoverage: 0, largestImageCoverage: 0 });
    expect(decidePageRaster({ nativeWords: 0, images: { count: 0, coverage: 0, largestCoverage: 0 } }).read).toBe(false);
    const outside = { ...item(1, { px: [2000, 2000], dpi: 300, bbox: [0, 0, 612, 792], obj: 6 }), bbox: [20_000, 20_000, 40_000, 40_000], coverage: 1 };
    const offPage = parse([docLine({ pageCount: 1 }), { ...page(1, 0, []), images: { imageCount: 1, imageCoverage: 1, largestImageCoverage: 1, fullPageImage: true, scan: "single", items: [outside], itemsTruncated: false, truncated: false } }, runLine({ pagesEmitted: 1 })], 1);
    expect(pageImageEvidenceFromDopplerFacts({ facts: offPage, pageCount: 1, pageTexts: [""] })?.[0]).toMatchObject({ imageCount: 0, largestImageCoverage: 0 });
  });
});
