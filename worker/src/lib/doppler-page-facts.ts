/**
 * Strict, bounded reader for Doppler's per-page facts (`doppler-page-facts/1`, JSON lines: one `doc` line, one `page` line
 * per page, one `run` line). The contract lives in Doppler's `docslurp/page-facts/` (README.md and the JSON Schema).
 *
 * The bytes come from the PDF VM, which read a customer file: they are untrusted. This reader
 * - bounds everything before it parses: total bytes (a per-page budget under an absolute ceiling), line length, line count,
 *   list lengths and string lengths;
 * - accepts ASCII lines only (the contract escapes everything else), finite numbers only, ratios in 0..1, non-negative
 *   integer counts, closed enums (unknown values are dropped, as the contract asks), and page numbers within the page
 *   count the host measured itself;
 * - never keeps a string from the document: `producer` and `creator` are not read at all;
 * - turns a malformed line, page or family into "unknown" (absent), never a guess. A broken doc line refuses the whole
 *   input, as does an oversized one.
 *
 * Facts are routing evidence only. Billing and limits use the host's own page count (pdfpagecount), never the facts'
 * `pageCount`, which is kept as `reportedPageCount` for diagnostics.
 */

import { validateRasterTextRegions } from "./raster-text-regions.js";
import {
  DOPPLER_ENCODING_COUNTS_MAX, DOPPLER_FLAG_WORD_MAX, DOPPLER_MATH_FLAGS, DOPPLER_TABLE_FLAGS, decodeDopplerFlags, dopplerEncodingNibble,
  type DopplerMathFlag, type DopplerTableFlag,
} from "./doppler-encoding-facts.js";

export const DOPPLER_PAGE_FACTS_SCHEMA = "doppler-page-facts/1";

/** Byte budget: a base for the doc and run lines plus a per-page allowance (a full-level page with 32 image items is ~10 KB), under an absolute ceiling. */
export const DOPPLER_PAGE_FACTS_BASE_BYTES = 256 * 1024;
export const DOPPLER_PAGE_FACTS_BYTES_PER_PAGE = 12 * 1024;
export const DOPPLER_PAGE_FACTS_MAX_BYTES = 64 * 1024 * 1024;
/** One line (a full-level page with 32 image items and 32 clusters is a few KiB). */
export const DOPPLER_PAGE_FACTS_MAX_LINE_BYTES = 64 * 1024;
/** The largest page count the reader accepts from the host. */
export const DOPPLER_PAGE_FACTS_MAX_PAGES = 100_000;
/** Lines beyond the doc line, one page line per page and the run line that a valid stream never needs. */
const LINE_SLACK = 16;

/** The byte budget for a document of `pageCount` pages (host-measured). */
export function dopplerPageFactsByteBudget(pageCount: number): number {
  const pages = Number.isSafeInteger(pageCount) && pageCount > 0 ? Math.min(pageCount, DOPPLER_PAGE_FACTS_MAX_PAGES) : 1;
  return Math.min(DOPPLER_PAGE_FACTS_MAX_BYTES, DOPPLER_PAGE_FACTS_BASE_BYTES + DOPPLER_PAGE_FACTS_BYTES_PER_PAGE * pages);
}

// ── Vocabularies (closed sets; unknown values are dropped) ──

const FAMILIES = ["fonts", "oddtext", "images-detail", "vectors", "forms", "annots", "ocg", "structure", "mathtables"] as const;
const FEATURES = [
  "acroform-empty", "acroform-filled", "annotation-freetext", "annotation-highlight", "annotation-other", "annotation-text",
  "drawing-limit", "embedded-files", "encrypted-empty-password", "encrypted-user-password", "huge-page", "javascript-present",
  "layered-scan", "link-internal", "link-uri", "no-tounicode", "ocg-hidden", "ocg-visible", "rotated-content", "rotated-page",
  "scan-page", "type3-font", "xfa-present",
] as const;
const WARNINGS = [
  "bad-content-stream", "broken-image", "internal-error", "io-error", "limit-hit", "missing-font", "non-finite", "out-of-range",
  "page-failed", "syntax-error", "syntax-warning", "unimplemented", "xref-repaired", "xref-repaired-earlier",
] as const;
const TEXT_LAYERS = ["none", "invisible", "visible", "mixed"] as const;
const SCANS = ["none", "single", "tiled", "layered"] as const;
const FILTERS = ["none", "dct", "jpx", "jbig2", "ccitt", "flate", "lzw", "rl", "other"] as const;
const COLOR_SPACES = ["none", "gray", "rgb", "cmyk", "indexed", "lab", "icc1", "icc3", "icc4", "sep", "devn", "other"] as const;
const COPY_CLASSES = ["jpeg", "bilevel", "decode", "render"] as const;
const ANNOT_SUBTYPES = [
  "text", "link", "freeText", "line", "square", "circle", "polygon", "polyLine", "highlight", "underline", "squiggly", "strikeOut",
  "stamp", "caret", "ink", "popup", "fileAttachment", "sound", "movie", "widget", "screen", "printerMark", "trapNet", "watermark",
  "threeD", "richMedia", "other",
] as const;
const PERMISSIONS = ["print", "printHighRes", "modify", "copy", "annotate", "fillForms", "accessibility", "assemble"] as const;
const DOC_TRUNCATED = ["embeddedFiles", "outlineCount", "strings"] as const;

export type DopplerPageFactsFamily = (typeof FAMILIES)[number];
export type DopplerUnusualFeature = (typeof FEATURES)[number];
export type DopplerParseWarning = (typeof WARNINGS)[number];
export type DopplerTextLayer = (typeof TEXT_LAYERS)[number];
export type DopplerScan = (typeof SCANS)[number];
export type DopplerImageFilter = (typeof FILTERS)[number];
export type DopplerColorSpace = (typeof COLOR_SPACES)[number];
export type DopplerImageCopy = (typeof COPY_CLASSES)[number];
export type DopplerAnnotSubtype = (typeof ANNOT_SUBTYPES)[number];

export type Box = [number, number, number, number];

/** `fonts.mathClasses` keys (glyph counts by font class; a fixed vocabulary, never a font name). */
const MATH_FONT_CLASSES = ["texType1", "otfMath", "officeMath", "webMath", "symbol", "type3Bitmap", "text"] as const;
export type DopplerMathFontClass = (typeof MATH_FONT_CLASSES)[number];
const MATH_REGION_KINDS = ["text", "outline", "raster"] as const;
const RULE_TABLE_STYLES = ["booktabs", "open"] as const;

// ── Typed facts (field names as on the wire; a family that was not computed or did not validate is absent) ──

export interface DopplerGeometry {
  widthPt: number;
  heightPt: number;
  rotation: 0 | 90 | 180 | 270;
  userUnit: number;
  mediaBox?: Box;
  cropBox?: Box;
  /** A producer supplied a box that failed validation. Its placement frame cannot authorize a crop. */
  rasterCropFrameUnknown?: true;
}

export interface DopplerTextFacts {
  charCount: number;
  visibleCharCount: number;
  invisibleCharCount: number;
  wordCount: number;
  visibleWordCount: number;
  invisibleWordCount: number;
  /** Unknown value on the wire: the whole `text` family is unknown (it decides routing). */
  textLayer: DopplerTextLayer;
  textCoverage: number;
  clippedCharCount?: number;
  controlCharRatio?: number;
  privateUseRatio?: number;
  replacementCharRatio?: number;
  mathGlyphRatio?: number;
  verticalCharRatio?: number;
  rotatedTextRatio?: number;
  textOverImageRatio?: number;
  invisibleOverFullPageImage?: boolean;
  /** `oddtext`/`mathtables`: characters by Unicode math block, and the share of them drawn by text fonts (added within /1). */
  unicodeMath?: DopplerUnicodeMath;
}

export interface DopplerUnicodeMath {
  greek: number;
  scripts: number;
  operators: number;
  mathAlphanumeric: number;
  arrows: number;
  letterlike: number;
  plainRatio: number;
}

export interface DopplerFontFacts {
  count: number;
  smallestPt?: number;
  type3: number;
  nonEmbedded: number;
  cid: number;
  noToUnicode: number;
  glyphCount: number;
  unmappedGlyphRatio?: number;
  ocrFontHint: boolean;
  truncated: boolean;
  /** `fonts`/`mathtables`: glyphs drawn by font class (added within /1). */
  mathClasses?: Record<DopplerMathFontClass, number>;
}

export interface DopplerImageItem {
  index: number;
  bbox: Box;
  coverage: number;
  px: [number, number];
  dpi: [number, number];
  filter: DopplerImageFilter;
  bpc?: number;
  colorSpace: DopplerColorSpace;
  imageMask: boolean;
  softMask: boolean;
  mask: boolean;
  decode: boolean;
  inline: boolean;
  obj?: number;
  copy: DopplerImageCopy;
  /**
   * Words of the page whose box lies inside this image's box (within 1 pt), visible and invisible as `text` counts them
   * (added within /1). Both or neither: absent from older builds, without the `text` family, or when either contradicts
   * the page's own counts.
   */
  visibleWordsInside?: number;
  invisibleWordsInside?: number;
  /**
   * Words of the page whose box *centre* lies inside this image's box (within 1 pt), visible and invisible (Doppler #44,
   * added within /1): the layout walker's `wordsInside` test. Both or neither; absent from older builds, without the
   * `text` family, past the page's own counts, or below the whole-box counts (a word wholly inside has its centre inside).
   */
  visibleWordsCentredInside?: number;
  invisibleWordsCentredInside?: number;
  /**
   * The stream's declared /Length over its pixels (added within /1): what the file says, which a crafted file can inflate.
   * A routing hint only, never a billing input. Absent (unknown, never 0) without a consistent /Length, for inline images
   * and for external (/F) data.
   */
  bytesPerPixel?: number;
  /** `mathtables`: a formula-strip shape, and whether it sits in the text flow (added within /1). */
  stripLike?: boolean;
  inTextFlow?: boolean;
}

export interface DopplerImageFacts {
  imageCount: number;
  imageCoverage: number;
  largestImageCoverage: number;
  fullPageImage: boolean;
  /** Unknown value on the wire: the whole `images` family is unknown. */
  scan: DopplerScan;
  scanImage?: number;
  maskCount?: number;
  inlineCount?: number;
  /** Absent when not computed or when the list did not validate (unknown, not empty). */
  items?: DopplerImageItem[];
  itemsTruncated?: boolean;
  truncated: boolean;
  /** `mathtables`: images (all, not only those listed) that are formula strips in the text flow (added within /1). */
  mathStrips?: number;
}

export interface DopplerVectorCluster {
  bbox: Box;
  paths: number;
  curves: number;
  segments: number;
}

/** A ruled grid (Doppler's ruled-table search, from the rules alone). `columns` 1 (horizontal rules only) is weak evidence. */
export interface DopplerVectorGrid {
  /** Page points, top-left origin, inside the page (within 1 pt). */
  bbox: Box;
  rows: number;
  columns: number;
  coverage: number;
  /**
   * Thin-rule counts (Doppler #44, added within /1): the distinct horizontal and vertical thin-rule lines of the grid as the
   * layout walker's `ruled_grids` counts them, the box sides those rules cover (0..4), and whether they are one connected
   * set (the walker's grid). All four or none: absent from older builds and when Doppler withholds them.
   */
  hRules?: number;
  vRules?: number;
  outerSides?: number;
  connected?: boolean;
}

export interface DopplerVectorFacts {
  paths: number;
  filled: number;
  stroked: number;
  coverage: number;
  uncoveredRatio?: number;
  hRules: number;
  vRules: number;
  ruleGridScore: number;
  shadings: number;
  patterns: number;
  clips: number;
  figureClusters: number;
  /** Absent when the list did not validate. */
  clusters?: DopplerVectorCluster[];
  clustersTruncated: boolean;
  /**
   * Ruled grids, at most 64 (added within /1). Absent from older builds: unknown. Present only with `gridsTruncated`; a
   * list that does not validate, or a box off the page, makes the whole `vectors` family unknown.
   */
  grids?: DopplerVectorGrid[];
  /** The grid list may be incomplete (a cap was hit): an empty list is then not proof that there is no table. */
  gridsTruncated?: boolean;
  /**
   * Walker grids (connected thin rules) that no counted grid stands for (Doppler #44, added within /1). Absent from older
   * builds and when the thin-rule search was incomplete. Present only with `grids`; required when any grid has counts.
   */
  unlistedRuledGrids?: number;
  /** `mathtables`: drawing clusters shaped like glyph outlines in the text flow (formulas drawn as outlines; added within /1). */
  glyphOutlineClusters?: number;
  /** `mathtables`: tables ruled only horizontally, at most 64 (added within /1). Absent when the list did not validate. */
  ruleTables?: DopplerRuleTable[];
  ruleTablesTruncated?: boolean;
  limitHit: boolean;
}

/** A table ruled only horizontally (Doppler's `vectors.ruleTables`). */
export interface DopplerRuleTable {
  bbox: Box;
  rows: number;
  columns: number;
  hRules: number;
  style: (typeof RULE_TABLE_STYLES)[number];
}

/**
 * The page's tagged structure (`structure`/`mathtables`, added within /1). Counts are lower bounds when `truncated`.
 *
 * Released Doppler (d317bea, #51) writes only the marked-content ActualText counts: `{actualText, actualTextTexLike,
 * truncated}`. Its per-page structure-tree walk was removed in review, so the tree counts (formulas, tables, MathML, Alt
 * text...) are optional: absent means unknown, never 0. A page line with only the three released keys keeps the family.
 */
export interface DopplerStructureFacts {
  actualText: number;
  actualTextTexLike: number;
  truncated: boolean;
  formulas?: number;
  tables?: number;
  tableRows?: number;
  tableCells?: number;
  spannedCells?: number;
  mathml?: number;
  mathmlFiles?: number;
  altText?: number;
  altTextTexLike?: number;
  markedActualText?: number;
  markedActualTextTexLike?: number;
  /** Part of the structure could not be read: the counts are not a definite 0. */
  unknown?: boolean;
}

/** A math region (`full` level): text (math-font words), outline (glyph outlines) or raster (formula strips). */
export interface DopplerMathRegion {
  kind: (typeof MATH_REGION_KINDS)[number];
  bbox: Box;
}

export interface DopplerFormFacts {
  fields: number;
  text: number;
  checkbox: number;
  radio: number;
  choice: number;
  signature: number;
  pushButton: number;
  filled: number;
  empty: number;
  valueAppearanceMismatch: number;
  signed: number;
  unsigned: number;
  truncated: boolean;
}

export interface DopplerAnnotFacts {
  count: number;
  /** Known subtypes only; an unknown key is dropped. */
  bySubtype: Partial<Record<DopplerAnnotSubtype, number>>;
  linkUri: number;
  linkInternal: number;
  linkOther: number;
  visibleAppearance: number;
  truncated: boolean;
}

export interface DopplerLayerFacts {
  hiddenContent: boolean;
  visibleContent: boolean;
  hiddenOps: number;
  visibleOps: number;
}

/** One page's facts. `failed`: Doppler could not display the page (no other facts). */
export interface DopplerPageFacts {
  page: number;
  failed?: true;
  geometry?: DopplerGeometry;
  /** Advisory raster-text rectangles in normalized displayed-page coordinates. Never authorizes an OCR read. */
  rasterTextRegions?: Box[];
  text?: DopplerTextFacts;
  fonts?: DopplerFontFacts;
  images?: DopplerImageFacts;
  vectors?: DopplerVectorFacts;
  forms?: DopplerFormFacts;
  annots?: DopplerAnnotFacts;
  layers?: DopplerLayerFacts;
  /** `structure`/`mathtables`: the page's tagged structure (added within /1). */
  structure?: DopplerStructureFacts;
  /**
   * `mathtables` (any level): the packed router words (lib/doppler-encoding-facts.ts decodes them). All three or none; a
   * set that contradicts its own names (`mathFlags`/`tableFlags`) or counts is unknown (absent).
   */
  mathBits?: number;
  tableBits?: number;
  encodingCounts?: number;
  /** `full`: the words as names, in bit order (only names this build knows; the words are the source of truth). */
  mathFlags?: DopplerMathFlag[];
  tableFlags?: DopplerTableFlag[];
  /** `full`: math regions, top to bottom, at most 64; absent when the list did not validate or a box is off the page. */
  mathRegions?: DopplerMathRegion[];
  mathRegionsTruncated?: boolean;
  mathLayout?: Partial<Record<"readableGlyphs" | "unreadableGlyphs" | "stackedRegions" | "fractionBars" | "matrixRegions", number>>;
  /** `untrustedTables`: text-layer tables whose grid Doppler is not confident in (absent from older Doppler: unknown). */
  tableLayout?: Partial<Record<"ruledGrids" | "whitespaceTables" | "shadedRowTables" | "rasterTableLike" | "outlinedTextGrids" | "mathGrids" | "untrustedTables", number>>;
  parseWarnings: DopplerParseWarning[];
  unusualFeatures: DopplerUnusualFeature[];
  factsMs?: number;
}

/** The doc line, without the document's own strings (`producer`, `creator` are never read). */
export interface DopplerDocFacts {
  level?: "basic" | "full";
  include?: DopplerPageFactsFamily[];
  scanThresholds?: { minCoverage: number; maxVisibleWords: number; layerOverlap: number };
  error?: "open-failed" | "damaged";
  locked?: boolean;
  /** Doppler's own `/Count`: diagnostics only. Never bills, limits or authorizes anything. */
  reportedPageCount?: number;
  pdfVersion?: string;
  linearized?: boolean;
  xref?: "ok" | "repaired";
  encryption?: "none" | "empty-user-password" | "user-password-required";
  permissions?: Partial<Record<(typeof PERMISSIONS)[number], boolean>>;
  incrementalUpdates?: number;
  tagged?: boolean;
  markedContent?: boolean;
  outlineCount?: number;
  pageLabels?: boolean;
  embeddedFiles?: number;
  javascript?: boolean;
  openAction?: boolean;
  launchAction?: boolean;
  truncated?: Array<(typeof DOC_TRUNCATED)[number]>;
  acroForm?: "none" | "present";
  needAppearances?: boolean;
  xfa?: "none" | "static" | "dynamic";
  ocgCount?: number;
  ocgOffByDefault?: number;
  /** `structure`/`mathtables`: MathML files the catalog's /AF associates with the whole document (added within /1). */
  mathmlFiles?: number;
  unusualFeatures: DopplerUnusualFeature[];
}

export interface DopplerRunFacts {
  pagesEmitted: number;
  pagesFailed: number;
  stop?: "max-pages";
  /** Doppler's build, kept only as a dotted version and a hex commit (anything else is dropped). */
  version?: string;
  commit?: string;
  totalMs?: number;
  peakRssKiB?: number;
}

/** What the reader kept, and how much it had to set aside. */
export interface DopplerPageFactsSummary {
  /** The host's page count the facts were bounded by. */
  pageCount: number;
  pagesKnown: number;
  pagesFailed: number;
  /** Lines set aside: malformed JSON, non-ASCII, over-long, wrong schema or type, out of order, out of range, duplicate. */
  linesDropped: number;
  /** A run line arrived last: the stream was not cut short. */
  complete: boolean;
}

export interface DopplerPageFactsDocument {
  doc: DopplerDocFacts;
  pages: Map<number, DopplerPageFacts>;
  run: DopplerRunFacts | null;
  summary: DopplerPageFactsSummary;
}

export type DopplerPageFactsRefusal = "unsupported-input" | "page-count" | "oversized" | "too-many-lines" | "header";

export type DopplerPageFactsParse =
  | { ok: true; facts: DopplerPageFactsDocument }
  | { ok: false; reason: DopplerPageFactsRefusal };

// ── Value checks ──

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (o: Obj, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** A non-negative safe integer, at most `max`. */
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}
function ratio(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}
/** Page points: finite and within ±10^9, as the contract clamps them. */
function points(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9 ? value : undefined;
}
function nonNegative(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}
function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
function oneOf<T extends string | number>(set: readonly T[], value: unknown): T | undefined {
  return (set as readonly unknown[]).includes(value) ? value as T : undefined;
}
function box(value: unknown): Box | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const out = value.map(points);
  return out.every((v) => v !== undefined) ? out as Box : undefined;
}
/** A closed-vocabulary list: unknown values dropped, duplicates removed, sorted. Over `max` entries: unknown. */
function vocabulary<T extends string>(set: readonly T[], value: unknown, max: number): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const kept = new Set<T>();
  for (const item of value) if ((set as readonly unknown[]).includes(item)) kept.add(item as T);
  return [...kept].sort();
}

/**
 * Collect fields: `required` ones must validate or the whole family is unknown (undefined); optional ones are kept only
 * when they validate. Keys are fixed by the caller, so nothing from the input names a property of the result.
 */
function family<T>(source: unknown, required: Record<string, (v: unknown) => unknown>, optional: Record<string, (v: unknown) => unknown> = {}): T | undefined {
  if (!isObj(source)) return undefined;
  const out: Obj = {};
  for (const [key, check] of Object.entries(required)) {
    const value = has(source, key) ? check(source[key]) : undefined;
    if (value === undefined) return undefined;
    out[key] = value;
  }
  for (const [key, check] of Object.entries(optional)) {
    if (!has(source, key)) continue;
    const value = check(source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

// ── Families ──

function geometry(value: unknown): DopplerGeometry | undefined {
  const result = family<DopplerGeometry>(value, {
    // A page side is a size: negative is not a fact.
    widthPt: (v) => nonNegative(v, 1e9), heightPt: (v) => nonNegative(v, 1e9), rotation: (v) => oneOf([0, 90, 180, 270] as const, v),
    userUnit: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0.0001 && v <= 1_000_000 ? v : undefined,
  }, { mediaBox: box, cropBox: box });
  if (result && isObj(value) && (value.rasterCropFrameUnknown === true || (has(value, "mediaBox") && !result.mediaBox) || (has(value, "cropBox") && !result.cropBox))) {
    result.rasterCropFrameUnknown = true;
  }
  return result;
}

function text(value: unknown): DopplerTextFacts | undefined {
  const facts = family<DopplerTextFacts>(value, {
    charCount: count, visibleCharCount: count, invisibleCharCount: count, wordCount: count, visibleWordCount: count,
    invisibleWordCount: count, textLayer: (v) => oneOf(TEXT_LAYERS, v), textCoverage: ratio,
  }, {
    clippedCharCount: count, controlCharRatio: ratio, privateUseRatio: ratio, replacementCharRatio: ratio, mathGlyphRatio: ratio,
    verticalCharRatio: ratio, rotatedTextRatio: ratio, textOverImageRatio: ratio, invisibleOverFullPageImage: bool,
    unicodeMath: (v) => family<DopplerUnicodeMath>(v, {
      greek: count, scripts: count, operators: count, mathAlphanumeric: count, arrows: count, letterlike: count, plainRatio: ratio,
    }),
  });
  // Counts that contradict each other are not facts.
  if (!facts) return undefined;
  if (facts.visibleCharCount + facts.invisibleCharCount !== facts.charCount) return undefined;
  if (facts.visibleWordCount + facts.invisibleWordCount !== facts.wordCount) return undefined;
  if (facts.clippedCharCount !== undefined && facts.clippedCharCount > facts.invisibleCharCount) return undefined;
  const layer = facts.wordCount === 0 ? "none" : facts.invisibleWordCount === 0 ? "visible" : facts.visibleWordCount === 0 ? "invisible" : "mixed";
  if (facts.textLayer !== layer) return undefined;
  return facts;
}

function fonts(value: unknown): DopplerFontFacts | undefined {
  return family<DopplerFontFacts>(value, {
    count: (v) => count(v, 256), type3: count, nonEmbedded: count, cid: count, noToUnicode: count, glyphCount: count,
    ocrFontHint: bool, truncated: bool,
  }, {
    smallestPt: (v) => nonNegative(v, 1e9), unmappedGlyphRatio: ratio,
    mathClasses: (v) => family<Record<DopplerMathFontClass, number>>(v, Object.fromEntries(MATH_FONT_CLASSES.map((key) => [key, count]))),
  });
}

const MAX_ITEMS = 32;

function imageItem(value: unknown): DopplerImageItem | undefined {
  const item = family<DopplerImageItem>(value, {
    index: (v) => count(v) !== undefined && (v as number) >= 1 ? v : undefined,
    bbox: box, coverage: ratio,
    px: (v) => Array.isArray(v) && v.length === 2 && v.every((n) => count(n) !== undefined) ? [v[0], v[1]] : undefined,
    dpi: (v) => Array.isArray(v) && v.length === 2 && v.every((n) => points(n) !== undefined) ? [v[0], v[1]] : undefined,
    filter: (v) => oneOf(FILTERS, v), colorSpace: (v) => oneOf(COLOR_SPACES, v), imageMask: bool, softMask: bool, mask: bool,
    decode: bool, inline: bool, copy: (v) => oneOf(COPY_CLASSES, v),
  }, {
    bpc: (v) => count(v, 32) !== undefined && (v as number) >= 1 ? v : undefined,
    obj: (v) => count(v) !== undefined && (v as number) >= 1 ? v : undefined,
    visibleWordsInside: (v) => count(v), invisibleWordsInside: (v) => count(v),
    visibleWordsCentredInside: (v) => count(v), invisibleWordsCentredInside: (v) => count(v),
    bytesPerPixel: (v) => nonNegative(v, 1e9),
    stripLike: bool, inTextFlow: bool,
  });
  if (!item) return undefined;
  // Words inside come as pairs: one alone is not a count of the words inside.
  if ((item.visibleWordsInside === undefined) !== (item.invisibleWordsInside === undefined)) {
    delete item.visibleWordsInside;
    delete item.invisibleWordsInside;
  }
  if ((item.visibleWordsCentredInside === undefined) !== (item.invisibleWordsCentredInside === undefined)) dropCentred(item);
  // A word wholly inside the box has its centre inside it: centred counts below the whole-box ones contradict them, and
  // neither pair is a fact then.
  if (item.visibleWordsCentredInside !== undefined && item.visibleWordsInside !== undefined &&
      (item.visibleWordsInside > item.visibleWordsCentredInside || item.invisibleWordsInside! > item.invisibleWordsCentredInside!)) {
    dropCentred(item);
    delete item.visibleWordsInside;
    delete item.invisibleWordsInside;
  }
  // The contract has no stream length for an inline image: a value there is not a fact.
  if (item.inline) delete item.bytesPerPixel;
  return item;
}

function dropCentred(item: DopplerImageItem): void {
  delete item.visibleWordsCentredInside;
  delete item.invisibleWordsCentredInside;
}

/** A list of family objects: over the cap, or any entry that does not validate, makes the whole list unknown. */
function list<T>(value: unknown, max: number, item: (v: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const out: T[] = [];
  for (const entry of value) {
    const parsed = item(entry);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out;
}

function images(value: unknown): DopplerImageFacts | undefined {
  const facts = family<DopplerImageFacts>(value, {
    imageCount: count, imageCoverage: ratio, largestImageCoverage: ratio, fullPageImage: bool, scan: (v) => oneOf(SCANS, v),
    truncated: bool,
  }, {
    scanImage: (v) => count(v) !== undefined && (v as number) >= 1 ? v : undefined, maskCount: count, inlineCount: count,
    items: (v) => list(v, MAX_ITEMS, imageItem), itemsTruncated: bool, mathStrips: count,
  });
  if (!facts) return undefined;
  if (facts.items && facts.items.length > facts.imageCount) delete facts.items;
  return facts;
}

function cluster(value: unknown): DopplerVectorCluster | undefined {
  return family<DopplerVectorCluster>(value, { bbox: box, paths: count, curves: count, segments: count });
}

/** Doppler's cap on grids per page. */
const MAX_GRIDS = 64;
/** Grid rows and columns are bands between at most 4,096 rule rows (a shaded box counts two) and column lines a direction. */
const MAX_GRID_BANDS = 8_192;
/** Distinct thin-rule lines a grid can count in one direction (Doppler withholds the counts past 4,096 thin rules a way). */
const MAX_THIN_RULE_LINES = 4_096;
/** Thin-rule sets with 2 or more horizontal lines: at most half the 4,096 horizontal thin rules a page can have counted. */
const MAX_UNLISTED_GRIDS = MAX_THIN_RULE_LINES / 2;
const THIN_RULE_KEYS = ["hRules", "vRules", "outerSides", "connected"] as const;

function grid(value: unknown): DopplerVectorGrid | undefined {
  const band = (v: unknown) => count(v, MAX_GRID_BANDS) !== undefined && (v as number) >= 1 ? v : undefined;
  const out = family<DopplerVectorGrid>(value, { bbox: box, rows: band, columns: band, coverage: ratio }, {
    hRules: (v) => count(v, MAX_THIN_RULE_LINES), vRules: (v) => count(v, MAX_THIN_RULE_LINES), outerSides: (v) => count(v, 4),
    connected: bool,
  });
  if (!out || !isObj(value)) return undefined;
  // The thin-rule counts come as a set: all four valid, or none on the wire. A partial or malformed set is not the
  // walker's count, and the grid (so its list, so `vectors`) is unknown rather than read as an older build's grid.
  const onWire = THIN_RULE_KEYS.filter((key) => has(value, key)).length;
  const kept = THIN_RULE_KEYS.filter((key) => out[key] !== undefined).length;
  if (onWire !== 0 && (onWire !== THIN_RULE_KEYS.length || kept !== THIN_RULE_KEYS.length)) return undefined;
  return out;
}

/** Doppler's cap on rule tables per page; rows and columns are bands between at most 4,096 rules a direction. */
const MAX_RULE_TABLES = 64;

function ruleTable(value: unknown): DopplerRuleTable | undefined {
  const band = (min: number) => (v: unknown) => count(v, MAX_GRID_BANDS) !== undefined && (v as number) >= min ? v : undefined;
  return family<DopplerRuleTable>(value, {
    bbox: box, rows: band(2), columns: band(2), hRules: band(2), style: (v) => oneOf(RULE_TABLE_STYLES, v),
  });
}

function vectors(value: unknown): DopplerVectorFacts | undefined {
  const facts = family<DopplerVectorFacts>(value, {
    paths: (v) => count(v, 100_000), filled: count, stroked: count, coverage: ratio, hRules: count, vRules: count,
    ruleGridScore: ratio, shadings: count, patterns: count, clips: count, figureClusters: count,
    clusters: (v) => list(v, MAX_ITEMS, cluster), clustersTruncated: bool, limitHit: bool,
  }, {
    uncoveredRatio: ratio, grids: (v) => list(v, MAX_GRIDS, grid), gridsTruncated: bool,
    unlistedRuledGrids: (v) => count(v, MAX_UNLISTED_GRIDS),
    glyphOutlineClusters: count, ruleTables: (v) => list(v, MAX_RULE_TABLES, ruleTable), ruleTablesTruncated: bool,
  });
  if (!facts || !isObj(value)) return undefined;
  // Grids decide table routing: a list (or flag) on the wire that does not validate, or a list without its truncation flag,
  // makes the family unknown rather than leaving a partial or unqualified list. The flag alone (grouping cut short) stands.
  if ((has(value, "grids") && facts.grids === undefined) || (has(value, "gridsTruncated") && facts.gridsTruncated === undefined)) return undefined;
  if (facts.grids !== undefined && facts.gridsTruncated === undefined) return undefined;
  // Thin-rule counts (Doppler #44) qualify the list: `unlistedRuledGrids` that does not validate, comes without the list,
  // or is missing while a grid carries counts (Doppler writes both from one complete search) makes the family unknown.
  if (has(value, "unlistedRuledGrids") && facts.unlistedRuledGrids === undefined) return undefined;
  if (facts.unlistedRuledGrids !== undefined && facts.grids === undefined) return undefined;
  if (facts.unlistedRuledGrids === undefined && facts.grids?.some((g) => g.hRules !== undefined)) return undefined;
  // A grid's distinct lines are some of the page's own rules (thin rules are rules; boxes are not): more lines than the
  // page has rules contradicts them. Under `-glyphs` (pdftomarkdown --math) thin stencil masks are rules the page count
  // leaves out, so this is also what a math run can write. Its grid list is not the walker's, and reading it as an older
  // build's could turn a table into "no table" (a one-column grid reads as `[]`): the whole list goes, so the page's grids
  // are unknown (the table path stays open), and the rest of the family stands.
  if (facts.grids?.some((g) => g.hRules !== undefined && (g.hRules > facts.hRules || g.vRules! > facts.vRules))) dropGridList(facts);
  return facts;
}

function forms(value: unknown): DopplerFormFacts | undefined {
  return family<DopplerFormFacts>(value, {
    fields: count, text: count, checkbox: count, radio: count, choice: count, signature: count, pushButton: count, filled: count,
    empty: count, valueAppearanceMismatch: count, signed: count, unsigned: count, truncated: bool,
  });
}

function bySubtype(value: unknown): DopplerAnnotFacts["bySubtype"] | undefined {
  if (!isObj(value)) return undefined;
  const out: DopplerAnnotFacts["bySubtype"] = {};
  // Iterate the closed vocabulary, never the input's keys: an unknown (or hostile) key cannot name a property here.
  for (const subtype of ANNOT_SUBTYPES) {
    if (!has(value, subtype)) continue;
    const n = count(value[subtype]);
    if (n === undefined) return undefined;
    out[subtype] = n;
  }
  return out;
}

function annots(value: unknown): DopplerAnnotFacts | undefined {
  return family<DopplerAnnotFacts>(value, {
    count: (v) => count(v, 10_000), bySubtype, linkUri: count, linkInternal: count, linkOther: count, visibleAppearance: count,
    truncated: bool,
  });
}

function layers(value: unknown): DopplerLayerFacts | undefined {
  return family<DopplerLayerFacts>(value, { hiddenContent: bool, visibleContent: bool, hiddenOps: count, visibleOps: count });
}

function structure(value: unknown): DopplerStructureFacts | undefined {
  // Required: what released Doppler writes. Optional: the structure-tree counts an earlier build wrote (absent is unknown).
  const facts = family<DopplerStructureFacts>(value, { actualText: count, actualTextTexLike: count, truncated: bool }, {
    formulas: count, tables: count, tableRows: count, tableCells: count, spannedCells: count, mathml: count, mathmlFiles: count,
    altText: count, altTextTexLike: count, markedActualText: count, markedActualTextTexLike: count, unknown: bool,
  });
  if (!facts) return undefined;
  // A TeX-like count is a subset of its total: more TeX-like spans than spans is not a fact. The released pair failing
  // drops the family (unknown); an optional pair that fails is left out, the rest kept.
  if (facts.actualTextTexLike > facts.actualText) return undefined;
  for (const [total, texLike] of [["altText", "altTextTexLike"], ["markedActualText", "markedActualTextTexLike"]] as const) {
    if (facts[texLike] !== undefined && (facts[total] === undefined || facts[texLike]! > facts[total]!)) {
      delete facts[total];
      delete facts[texLike];
    }
  }
  return facts;
}

const PAGE_FAMILIES = { geometry, text, fonts, images, vectors, forms, annots, layers, structure } as const;

/** Doppler's cap on listed math regions per page. */
const MAX_MATH_REGIONS = 64;

function mathRegion(value: unknown): DopplerMathRegion | undefined {
  return family<DopplerMathRegion>(value, { kind: (v) => oneOf(MATH_REGION_KINDS, v), bbox: box });
}

/** Optional counts of a full-level layout object; a malformed value drops that count only. */
function layoutCounts<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, number>> | undefined {
  return family<Partial<Record<K, number>>>(value, {}, Object.fromEntries(keys.map((key) => [key, count])));
}

/**
 * The page's packed encoding words (`mathtables`), copied onto `out` only when all three validate and agree with what the
 * page says about them elsewhere:
 * - each word in range (32-bit flag words, a 52-bit count word);
 * - the full level's names (`mathFlags`, `tableFlags`), when present, name exactly the word's known bits;
 * - a flag defined by a count agrees with its nibble: `raster-strips` (mathStrips), `glyph-outlines`
 *   (glyphOutlineClusters), `formula-struct` (formulas), `tagged-table` (structure tables).
 * Anything else leaves all three absent: the page's encodings are unknown (the router keeps today's route), never zero.
 */
function encodingWords(value: Obj, out: DopplerPageFacts): void {
  const onWire = ["mathBits", "tableBits", "encodingCounts"].filter((key) => has(value, key)).length;
  if (onWire === 0) return;
  const mathBits = count(value.mathBits, DOPPLER_FLAG_WORD_MAX);
  const tableBits = count(value.tableBits, DOPPLER_FLAG_WORD_MAX);
  const encodingCounts = count(value.encodingCounts, DOPPLER_ENCODING_COUNTS_MAX);
  if (mathBits === undefined || tableBits === undefined || encodingCounts === undefined) return;
  const math = decodeDopplerFlags(mathBits, DOPPLER_MATH_FLAGS).flags;
  const table = decodeDopplerFlags(tableBits, DOPPLER_TABLE_FLAGS).flags;
  // Names on the wire (full level) must be the words' known names: unknown names are dropped as the contract asks, so a
  // newer name is not a disagreement, but a known name the word lacks (or the reverse) is.
  const sameNames = <T extends string>(wire: unknown, vocabulary: readonly T[], decoded: T[]) => {
    if (wire === undefined) return true;
    const names = vocabulary_(vocabulary, wire);
    return names !== undefined && names.length === decoded.length && decoded.every((name) => names.includes(name));
  };
  if (!sameNames(value.mathFlags, DOPPLER_MATH_FLAGS, math) || !sameNames(value.tableFlags, DOPPLER_TABLE_FLAGS, table)) return;
  const agrees = (flag: boolean, nibble: number) => flag === (nibble > 0);
  if (!agrees(math.includes("raster-strips"), dopplerEncodingNibble(encodingCounts, "mathStrips")) ||
      !agrees(math.includes("glyph-outlines"), dopplerEncodingNibble(encodingCounts, "glyphOutlineClusters")) ||
      !agrees(math.includes("formula-struct"), dopplerEncodingNibble(encodingCounts, "formulas")) ||
      !agrees(table.includes("tagged-table"), dopplerEncodingNibble(encodingCounts, "structureTables"))) return;
  out.mathBits = mathBits;
  out.tableBits = tableBits;
  out.encodingCounts = encodingCounts;
  if (value.mathFlags !== undefined) out.mathFlags = math;
  if (value.tableFlags !== undefined) out.tableFlags = table;
}

/** The order-preserving known names of a list (as `vocabulary`, without sorting), or undefined when it is not a list. */
function vocabulary_<T extends string>(set: readonly T[], value: unknown): T[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  return value.filter((item): item is T => (set as readonly unknown[]).includes(item));
}

/** The math and table fields of a page line (`mathtables`): the packed words, and the full level's readable fields. */
function mathTableFields(value: Obj, out: DopplerPageFacts): void {
  encodingWords(value, out);
  if (has(value, "mathRegions")) {
    const regions = list(value.mathRegions, MAX_MATH_REGIONS, mathRegion);
    if (regions) out.mathRegions = regions;
  }
  const truncated = bool(value.mathRegionsTruncated);
  if (truncated !== undefined) out.mathRegionsTruncated = truncated;
  const mathLayout = layoutCounts(value.mathLayout, ["readableGlyphs", "unreadableGlyphs", "stackedRegions", "fractionBars", "matrixRegions"] as const);
  if (mathLayout) out.mathLayout = mathLayout;
  const tableLayout = layoutCounts(value.tableLayout, ["ruledGrids", "whitespaceTables", "shadedRowTables", "rasterTableLike", "outlinedTextGrids", "mathGrids", "untrustedTables"] as const);
  if (tableLayout) out.tableLayout = tableLayout;
}

/** Slack for a box against the page's sides, as the contract allows a word box to pass an image's (1 pt). */
const PAGE_SLACK_PT = 1;

/**
 * The page's extent in the facts' coordinate space (the MediaBox, rotated, origin top left): the rotated MediaBox when
 * given, otherwise the page size (the two are given only when they differ from the CropBox). Null when unknown.
 */
function pageExtent(geometry: DopplerGeometry | undefined): [number, number] | null {
  if (!geometry) return null;
  const media = geometry.mediaBox;
  if (!media) return [geometry.widthPt, geometry.heightPt];
  const w = Math.abs(media[2] - media[0]), h = Math.abs(media[3] - media[1]);
  return geometry.rotation === 90 || geometry.rotation === 270 ? [h, w] : [w, h];
}

/** The page's extent in the facts' coordinate space (exported for the layout mapper's box shares). */
export function dopplerPageExtent(geometry: DopplerGeometry | undefined): [number, number] | null {
  return pageExtent(geometry);
}

/** A box ordered and inside the page within PAGE_SLACK_PT. */
function boxOnPage(b: Box, extent: [number, number]): boolean {
  const [w, h] = extent;
  return b[0] <= b[2] && b[1] <= b[3] && b[0] >= -PAGE_SLACK_PT && b[1] >= -PAGE_SLACK_PT && b[2] <= w + PAGE_SLACK_PT && b[3] <= h + PAGE_SLACK_PT;
}

/**
 * Checks across families of one page (the families validated alone first):
 * - every grid box must be on the page: a grid off the page, or grids without a page geometry to bound them, make
 *   `vectors` unknown;
 * - words inside an image (whole-box and centred) are bounded by the page's own counts: without `text`, or past them, the
 *   pair is unknown.
 */
function crossCheckPage(out: DopplerPageFacts): void {
  const grids = out.vectors?.grids;
  if (grids && grids.length > 0) {
    const extent = pageExtent(out.geometry);
    if (!extent || !grids.every((g) => boxOnPage(g.bbox, extent))) delete out.vectors;
  }
  // Math regions and rule tables are boxes a crop could be cut from: off the page (or with no page to bound them), the
  // list is unknown. Neither decides a route on its own (the packed words do), so only the list is dropped.
  const extent = pageExtent(out.geometry);
  if (out.mathRegions && out.mathRegions.length > 0 && (!extent || !out.mathRegions.every((r) => boxOnPage(r.bbox, extent)))) delete out.mathRegions;
  const ruleTables = out.vectors?.ruleTables;
  if (ruleTables && ruleTables.length > 0 && (!extent || !ruleTables.every((t) => boxOnPage(t.bbox, extent)))) delete out.vectors!.ruleTables;
  for (const item of out.images?.items ?? []) {
    const text = out.text;
    if (item.visibleWordsInside !== undefined && item.invisibleWordsInside !== undefined &&
        (!text || item.visibleWordsInside > text.visibleWordCount || item.invisibleWordsInside > text.invisibleWordCount)) {
      delete item.visibleWordsInside;
      delete item.invisibleWordsInside;
    }
    if (item.visibleWordsCentredInside !== undefined && item.invisibleWordsCentredInside !== undefined &&
        (!text || item.visibleWordsCentredInside > text.visibleWordCount || item.invisibleWordsCentredInside > text.invisibleWordCount)) {
      dropCentred(item);
    }
  }
}

/**
 * The page's facts may have been read from an object the file holds twice, after an earlier page rebuilt the
 * cross-reference table (`xref-repaired-earlier`): low confidence, for any fact of the page (its content stream is an
 * object too). Callers treat what could authorize a paid read from such a page as unknown: images' `px`, `dpi`,
 * `bytesPerPixel` and words inside, ruled grids, chart candidates; page-image evidence refuses the document.
 */
export function dopplerPageFactsLowConfidence(page: Pick<DopplerPageFacts, "parseWarnings">): boolean {
  return page.parseWarnings.includes("xref-repaired-earlier");
}

/**
 * Validate one page object (a wire `page` line). Null when the page number is missing,
 * out of 1..pageCount, or the required lists are malformed: the page is then unknown.
 */
export function validateDopplerPage(value: unknown, pageCount: number): DopplerPageFacts | null {
  if (!isObj(value)) return null;
  const page = count(value.page);
  if (page === undefined || page < 1 || page > pageCount) return null;
  const parseWarnings = vocabulary(WARNINGS, value.parseWarnings, 64);
  const unusualFeatures = vocabulary(FEATURES, value.unusualFeatures, 64);
  if (!parseWarnings || !unusualFeatures) return null;
  const out: DopplerPageFacts = { page, parseWarnings, unusualFeatures };
  if (has(value, "error") || (has(value, "failed") && value.failed === true)) {
    // A page Doppler could not display carries no other facts; any other error value is not a fact we know.
    if (has(value, "error") && value.error !== "failed") return null;
    out.failed = true;
    return out;
  }
  for (const [name, check] of Object.entries(PAGE_FAMILIES)) {
    if (!has(value, name)) continue;
    const parsed = check(value[name]);
    if (parsed !== undefined) (out as unknown as Obj)[name] = parsed;
  }
  if (out.geometry) {
    const regions = validateRasterTextRegions(value.rasterTextRegions);
    if (regions) out.rasterTextRegions = regions;
  }
  mathTableFields(value, out);
  crossCheckPage(out);
  const ms = nonNegative(value.factsMs, 86_400_000);
  if (ms !== undefined) out.factsMs = ms;
  return out;
}

/** Drop a vectors family's grid list (grids, its truncation flag, unlisted walker grids): the page's grids become unknown. */
function dropGridList(vectors: DopplerVectorFacts): void {
  delete vectors.grids;
  delete vectors.gridsTruncated;
  delete vectors.unlistedRuledGrids;
}

/**
 * The facts of a `-glyphs` run without what only a run without `-glyphs` vouches for: Doppler #44's walker-parity fields
 * (images' centred word counts) and the whole grid list. Doppler vouches for grids only when facts and Markdown come from
 * one `pdftotext -bbox-layout -rules` run without `-glyphs`; `pdftomarkdown --math` adds `-glyphs`, which turns thin
 * stencil masks into rules, so its grids are neither the walker's nor an older build's. Reading them as an older build's
 * would turn a one-column grid into "no table" (council #467), so they go, and the page's grids map as unknown (the table
 * path stays open). The page's rule counts stay: `-glyphs` only adds rules, so too few of them still proves no grid.
 * The result re-serializes without the list (dopplerPageFactsJsonl), so a served math result cannot bring it back.
 * Returns a copy; the input is not changed.
 */
export function withoutWalkerParityFacts<T extends Pick<DopplerPageFactsDocument, "pages">>(facts: T): T {
  const pages = new Map<number, DopplerPageFacts>();
  for (const [number, page] of facts.pages) {
    const copy: DopplerPageFacts = { ...page };
    if (page.vectors) {
      const vectors = { ...page.vectors };
      dropGridList(vectors);
      copy.vectors = vectors;
    }
    if (page.images?.items) {
      copy.images = { ...page.images, items: page.images.items.map(({ visibleWordsCentredInside: _a, invisibleWordsCentredInside: _b, ...item }) => item) };
    }
    pages.set(number, copy);
  }
  return { ...facts, pages };
}

/** The run line's build stamps, narrowed so they cannot carry free text: a dotted version and a hex commit. */
const VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$/;
const COMMIT = /^[0-9a-f]{0,40}$/;

/** Validate the doc line. Its document strings (`producer`, `creator`, `lang`) are never read. */
export function validateDopplerDoc(value: unknown): DopplerDocFacts | null {
  if (!isObj(value)) return null;
  const unusualFeatures = has(value, "unusualFeatures") ? vocabulary(FEATURES, value.unusualFeatures, 64) : [];
  if (!unusualFeatures) return null;
  const pick = <K extends keyof DopplerDocFacts>(key: K, wire: string, check: (v: unknown) => DopplerDocFacts[K] | undefined) => {
    if (!has(value, wire)) return;
    const parsed = check(value[wire]);
    if (parsed !== undefined) out[key] = parsed;
  };
  const out: DopplerDocFacts = { unusualFeatures };
  pick("level", "level", (v) => oneOf(["basic", "full"] as const, v));
  pick("include", "include", (v) => vocabulary(FAMILIES, v, FAMILIES.length));
  pick("scanThresholds", "scanThresholds", (v) => family(v, {
    minCoverage: (n) => ratio(n) !== undefined && (n as number) > 0 ? n : undefined, maxVisibleWords: count,
    layerOverlap: (n) => ratio(n) !== undefined && (n as number) > 0 ? n : undefined,
  }));
  pick("error", "error", (v) => oneOf(["open-failed", "damaged"] as const, v));
  pick("locked", "locked", bool);
  pick("reportedPageCount", "pageCount", (v) => count(v));
  pick("pdfVersion", "pdfVersion", (v) => typeof v === "string" && /^[12]\.[0-9]$/.test(v) ? v : undefined);
  pick("linearized", "linearized", bool);
  pick("xref", "xref", (v) => oneOf(["ok", "repaired"] as const, v));
  pick("encryption", "encryption", (v) => oneOf(["none", "empty-user-password", "user-password-required"] as const, v));
  pick("permissions", "permissions", (v) => {
    if (!isObj(v)) return undefined;
    const out: NonNullable<DopplerDocFacts["permissions"]> = {};
    for (const key of PERMISSIONS) if (has(v, key) && typeof v[key] === "boolean") out[key] = v[key] as boolean;
    return out;
  });
  pick("incrementalUpdates", "incrementalUpdates", (v) => count(v));
  pick("tagged", "tagged", bool);
  pick("markedContent", "markedContent", bool);
  pick("outlineCount", "outlineCount", (v) => count(v));
  pick("pageLabels", "pageLabels", bool);
  pick("embeddedFiles", "embeddedFiles", (v) => count(v));
  pick("javascript", "javascript", bool);
  pick("openAction", "openAction", bool);
  pick("launchAction", "launchAction", bool);
  pick("truncated", "truncated", (v) => vocabulary(DOC_TRUNCATED, v, DOC_TRUNCATED.length));
  pick("acroForm", "acroForm", (v) => oneOf(["none", "present"] as const, v));
  pick("needAppearances", "needAppearances", bool);
  pick("xfa", "xfa", (v) => oneOf(["none", "static", "dynamic"] as const, v));
  pick("ocgCount", "ocgCount", (v) => count(v));
  pick("ocgOffByDefault", "ocgOffByDefault", (v) => count(v));
  pick("mathmlFiles", "mathmlFiles", (v) => count(v));
  return out;
}

/** Validate the run line (or a stored run summary). Null when its required fields do not validate. */
export function validateDopplerRun(value: unknown): DopplerRunFacts | null {
  return family<DopplerRunFacts>(value, {
    pagesEmitted: count, pagesFailed: count,
  }, {
    version: (v) => typeof v === "string" && VERSION.test(v) ? v : undefined,
    commit: (v) => typeof v === "string" && COMMIT.test(v) ? v : undefined,
    stop: (v) => oneOf(["max-pages"] as const, v),
    totalMs: (v) => nonNegative(v, 86_400_000),
    peakRssKiB: (v) => count(v),
  }) ?? null;
}

// ── Lines ──

const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayGetter = (name: PropertyKey) => Object.getOwnPropertyDescriptor(TypedArrayPrototype, name)!.get!;
const TYPED_ARRAY_TAG = typedArrayGetter(Symbol.toStringTag) as (this: unknown) => string | undefined;
const TYPED_ARRAY_LENGTH = typedArrayGetter("byteLength");
const TYPED_ARRAY_OFFSET = typedArrayGetter("byteOffset");
const TYPED_ARRAY_BUFFER = typedArrayGetter("buffer");

/** A line's bytes are printable ASCII only (the contract escapes everything else; `\r` before `\n` is tolerated). */
function asciiLine(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const b = bytes[i]!;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

function parseLine(line: string): Obj | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObj(value) && value.schema === DOPPLER_PAGE_FACTS_SCHEMA && typeof value.type === "string" ? value : null;
  } catch {
    // Malformed JSON, or nesting deep enough to exhaust the parser's stack: the line is unknown.
    return null;
  }
}

/**
 * Parse a facts stream. `pageCount` is the host's own count (pdfpagecount): pages beyond it are dropped, and it sizes the
 * byte budget. Accepts the bytes (`Uint8Array`) or a string of the same ASCII text; anything else is refused.
 */
export function parseDopplerPageFacts(input: unknown, options: { pageCount: number }): DopplerPageFactsParse {
  const { pageCount } = options;
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > DOPPLER_PAGE_FACTS_MAX_PAGES) return { ok: false, reason: "page-count" };
  const budget = dopplerPageFactsByteBudget(pageCount);
  let bytes: Uint8Array;
  if (typeof input === "string") {
    // A string longer than the budget in UTF-16 units is over it in bytes too; non-ASCII lines are refused below.
    if (input.length > budget) return { ok: false, reason: "oversized" };
    // UTF-8, so a character above U+007E stays non-ASCII bytes the line check refuses (latin1 would keep its low byte only).
    bytes = Buffer.from(input, "utf8");
    if (bytes.byteLength > budget) return { ok: false, reason: "oversized" };
  } else if (ArrayBuffer.isView(input) && TYPED_ARRAY_TAG.call(input) === "Uint8Array") {
    // The intrinsic getters, not the object's: a subclass or proxy cannot misreport its length.
    const length = TYPED_ARRAY_LENGTH.call(input) as number;
    if (length > budget) return { ok: false, reason: "oversized" };
    bytes = Buffer.from(TYPED_ARRAY_BUFFER.call(input) as ArrayBuffer, TYPED_ARRAY_OFFSET.call(input) as number, length);
  } else {
    return { ok: false, reason: "unsupported-input" };
  }

  const maxLines = pageCount + 2 + LINE_SLACK;
  const pages = new Map<number, DopplerPageFacts>();
  const duplicates = new Set<number>();
  let doc: DopplerDocFacts | null = null;
  let run: DopplerRunFacts | null = null;
  let afterRun = false;
  let lastPage = 0;
  let linesDropped = 0;
  let lines = 0;
  const decoder = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(0x0a, start);
    // An unterminated last line may have been cut short (the contract says to drop it).
    if (newline === -1) { if (doc) linesDropped++; else return { ok: false, reason: "header" }; break; }
    const end = newline > start && bytes[newline - 1] === 0x0d ? newline - 1 : newline;
    const lineStart = start;
    start = newline + 1;
    // Blank lines count too: padding cannot buy parse time beyond the line cap.
    if (++lines > maxLines) return { ok: false, reason: "too-many-lines" };
    if (end === lineStart) continue;
    const usable = end - lineStart <= DOPPLER_PAGE_FACTS_MAX_LINE_BYTES && asciiLine(bytes, lineStart, end);
    const value = usable ? parseLine(decoder.toString("latin1", lineStart, end)) : null;

    if (!doc) {
      // The header decides whether anything here is facts: a broken doc line refuses the whole stream.
      if (!value || value.type !== "doc") return { ok: false, reason: "header" };
      doc = validateDopplerDoc(value);
      if (!doc) return { ok: false, reason: "header" };
      continue;
    }
    if (!value || afterRun) { linesDropped++; continue; }
    if (value.type === "run") {
      run = validateDopplerRun(value);
      afterRun = true;
      if (!run) linesDropped++;
      continue;
    }
    if (value.type !== "page") { linesDropped++; continue; }
    const page = validateDopplerPage(value, pageCount);
    // Pages come in ascending order; a repeated or out-of-order page makes that page unknown rather than picking one.
    const number = count(value.page);
    if (number !== undefined && number <= lastPage) {
      linesDropped++;
      if (pages.delete(number) || number === lastPage) duplicates.add(number);
      continue;
    }
    if (!page) { linesDropped++; if (number !== undefined && number <= pageCount) lastPage = number; continue; }
    lastPage = page.page;
    pages.set(page.page, page);
  }
  if (!doc) return { ok: false, reason: "header" };
  for (const number of duplicates) pages.delete(number);
  // A locked or unreadable document has no page facts, whatever followed its doc line.
  if (doc.locked || doc.error) pages.clear();
  let failed = 0;
  for (const page of pages.values()) if (page.failed) failed++;
  return {
    ok: true,
    facts: { doc, pages, run, summary: { pageCount, pagesKnown: pages.size, pagesFailed: failed, linesDropped, complete: run !== null } },
  };
}

/**
 * The validated facts as canonical doppler-page-facts/1 lines (only what the reader kept: no document strings, no unknown
 * fields), for a caller that must hand facts on to be accepted again (the first pass's stored batch result).
 */
export function dopplerPageFactsJsonl(facts: Pick<DopplerPageFactsDocument, "doc" | "pages" | "run">): string {
  const header = { schema: DOPPLER_PAGE_FACTS_SCHEMA };
  const { reportedPageCount, ...doc } = facts.doc;
  const lines: unknown[] = [{ ...header, type: "doc", ...doc, ...(reportedPageCount !== undefined ? { pageCount: reportedPageCount } : {}) }];
  for (const page of [...facts.pages.values()].sort((a, b) => a.page - b.page)) {
    const { failed, ...rest } = page;
    lines.push(failed ? { ...header, type: "page", page: page.page, error: "failed", parseWarnings: page.parseWarnings, unusualFeatures: page.unusualFeatures }
      : { ...header, type: "page", ...rest });
  }
  if (facts.run) lines.push({ ...header, type: "run", ...facts.run });
  return lines.map((line) => JSON.stringify(line) + "\n").join("");
}

// ── Request ──

/**
 * The families the host asks a provider to add to basic page facts: `mathtables` is Doppler's cheap router form (the basic
 * line plus three integers a page: mathBits, tableBits, encodingCounts). Passed as `pdftomarkdown --page-facts-include`
 * (pdftotext `-page-facts-include`, pdfpagefacts `-include`).
 */
export const DOPPLER_ROUTING_FACTS_INCLUDE: readonly DopplerPageFactsFamily[] = ["mathtables"];

/** What a provider should compute for a job's page facts, or undefined when page facts are off (they would be dropped). */
export function dopplerPageFactsRequest(env: NodeJS.ProcessEnv = process.env): { include: DopplerPageFactsFamily[] } | undefined {
  return dopplerPageFactsMode(env) === "off" ? undefined : { include: [...DOPPLER_ROUTING_FACTS_INCLUDE] };
}

// ── Mode ──

export const DOPPLER_PAGE_FACTS_ENV = "DOCSLURP_DOPPLER_PAGE_FACTS";
export type DopplerPageFactsMode = "off" | "store" | "use";

/**
 * `off`: facts a provider returns are dropped unread. `store` (default): parsed, and each page's text layer and scan
 * class recorded in document_page_facts (upsertPageFacts).
 * `use`: also stand in for layout facts when the provider returned none. An unknown value is `off`, said loudly: a typo
 * must not widen what untrusted facts can decide.
 */
export function dopplerPageFactsMode(env: NodeJS.ProcessEnv = process.env): DopplerPageFactsMode {
  const raw = env[DOPPLER_PAGE_FACTS_ENV]?.trim().toLowerCase();
  if (!raw) return "store";
  if (raw === "off" || raw === "store" || raw === "use") return raw;
  console.error(`[doppler-page-facts] ${DOPPLER_PAGE_FACTS_ENV}=${JSON.stringify(raw.slice(0, 32))} is not off|store|use; page facts are off`);
  return "off";
}
