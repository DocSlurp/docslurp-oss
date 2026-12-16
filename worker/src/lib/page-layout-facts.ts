import { mixedRasterRegionSchema, type AdaptivePageRoutingEntry, type PageLayoutImage, type PageTable } from "@docslurp/shared";

import { parsePageEncodingRoute, type PageEncodingRoute } from "./doppler-encoding-facts.js";
import { pageSize } from "./page-evidence.js";

/** One page of pdf-layout-facts@1 as routing reads it (worker/scripts/pdf_layout_facts.py `layout_facts`). */
export interface PageLayoutFacts {
  /** Placed images; null when the image listing or the walk is unknown for the page. */
  images: PageLayoutImage[] | null;
  /** The extractor's tables with their geometry; null when the page's Markdown was not given. */
  tables: PageTable[] | null;
  /** The text layer's word count; null when its word boxes are unknown. */
  words: number | null;
  /** Ruled grids (Doppler's ruling lines); null when the rules are unknown. */
  grids: PageTable[] | null;
  /** Share of the page covered by the union of its table boxes and grids; null when unknown. */
  tableCoverage: number | null;
  /** The page's visible box in points (the walker's measure of the page structure); null when unknown. */
  widthPt?: number | null;
  /** The placements and page raster share the same displayed coordinate frame. */
  rasterCropFrame?: true;
  /** A crop derived independently from validated VM facts when the base layout lacks suitable placements. */
  tablePreview?: true;
  mixedRasterRegion?: NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>;
  heightPt?: number | null;
  /** Words of the text layer drawn invisibly (render mode 3: an OCR layer over a scan); absent when unknown. */
  invisibleWords?: number | null;
  /** What the page's text layer is: none, invisible (an OCR layer), visible or mixed; absent when unknown. */
  textLayer?: "none" | "invisible" | "visible" | "mixed" | null;
  /** The largest placed image's share of the page (0..1), from page-level image facts; absent when unknown. */
  largestImageCoverage?: number | null;
  /**
   * Set (only with `grids: null`) when neither the walker nor the job's Doppler page facts could say whether the page has a
   * ruled grid (settleUnknownGrids). Routing then takes the table path: an unknown grid is never read as "no table".
   */
  gridsUnknown?: true;
  /**
   * What Doppler's math and table encoding facts say about the page (lib/doppler-encoding-facts.ts pageEncodingRoute), from
   * the same job's page facts: absent when they are unknown (not computed, truncated, a bit this build does not name).
   * Routing reads it only with DOCSLURP_ENCODING_FACTS_ROUTING on (routing/flags.ts).
   */
  encodings?: PageEncodingRoute;
  /**
   * Doppler's count of the page's text-layer tables whose grid it is not confident in (page facts
   * `tableLayout.untrustedTables`, lib/doppler-page-facts.ts), from the same job's page facts: absent when they do not state
   * it (older Doppler), which never reads as "every table is confident".
   */
  untrustedTables?: number;
}

const TEXT_LAYERS = new Set(["none", "invisible", "visible", "mixed"]);

/** Parse a pdf-layout-facts@1 payload into per-page facts; malformed pages are dropped (unknown), never guessed. */
export function parsePageLayoutFacts(payload: unknown, maxPage = 100_000): Map<number, PageLayoutFacts> {
  const out = new Map<number, PageLayoutFacts>();
  const root = payload as { version?: unknown; pages?: unknown } | null;
  if (!root || root.version !== "pdf-layout-facts@1" || !Array.isArray(root.pages)) return out;
  const num = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
  for (const entry of root.pages.slice(0, 100_000)) {
    const page = entry as Record<string, unknown> | null;
    const pageNumber = num(page?.pageNumber);
    if (!page || pageNumber === null || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > maxPage || page.known !== true) continue;
    const images = Array.isArray(page.images) ? (page.images as Array<Record<string, unknown>>).slice(0, 64).map((image) => {
      const bbox = Array.isArray(image.bbox) && image.bbox.length === 4 && image.bbox.every((v) => num(v) !== null) ? image.bbox as [number, number, number, number] : null;
      const ppi = Array.isArray(image.ppi) ? [num(image.ppi[0]), num(image.ppi[1])] as [number | null, number | null] : [null, null] as [null, null];
      return {
        bbox, coverage: num(image.coverage), widthPx: num(image.widthPx) ?? 0, heightPx: num(image.heightPx) ?? 0,
        bitsPerComponent: num(image.bitsPerComponent), colorSpace: typeof image.colorSpace === "string" ? image.colorSpace : "other",
        encoding: typeof image.encoding === "string" ? image.encoding : "other", ppi, bytesPerPixel: num(image.bytesPerPixel),
        repeated: image.repeated === true, wordsInside: num(image.wordsInside),
        ...(typeof image.cropWordsInside === "number" && Number.isSafeInteger(image.cropWordsInside) && image.cropWordsInside >= 0
          ? { cropWordsInside: image.cropWordsInside } : {}),
      } satisfies PageLayoutImage;
    }) : null;
    const tables = Array.isArray(page.tables) ? (page.tables as Array<Record<string, unknown>>).slice(0, 64).map((table) => ({
      rows: num(table.rows) ?? 0, columns: num(table.columns) ?? 0, coverage: num(table.coverage),
    })) : null;
    const grids = Array.isArray(page.grids) ? (page.grids as Array<Record<string, unknown>>).slice(0, 64).map((grid) => ({
      rows: num(grid.rows) ?? 0, columns: num(grid.columns) ?? 0, coverage: num(grid.coverage),
    })) : null;
    // A page size from the walk (its visible box), within page evidence's side bounds (pageSize).
    const size = pageSize(num(page.widthPt), num(page.heightPt));
    // Invisible-layer evidence (the batch guest's walk): a non-negative count, a known layer kind; anything else is unknown.
    const invisible = num(page.invisibleWords);
    const invisibleWords = invisible !== null && Number.isSafeInteger(invisible) && invisible >= 0 ? invisible : null;
    const textLayer = typeof page.textLayer === "string" && TEXT_LAYERS.has(page.textLayer) ? page.textLayer as NonNullable<PageLayoutFacts["textLayer"]> : null;
    const largest = num(page.largestImageCoverage);
    const largestImageCoverage = largest !== null && Number.isFinite(largest) && largest >= 0 && largest <= 1 ? largest : null;
    // Encodings stored with the page: re-derived from their flags (never trusted as a stored route), unknown when malformed.
    const encodings = page.encodings === undefined ? undefined : parsePageEncodingRoute(page.encodings);
    const region = page.mixedRasterRegion === undefined ? null : mixedRasterRegionSchema.safeParse(page.mixedRasterRegion);
    const untrusted = num(page.untrustedTables);
    const untrustedTables = untrusted !== null && Number.isSafeInteger(untrusted) && untrusted >= 0 ? untrusted : null;
    out.set(pageNumber, { images, tables, words: num(page.words), grids, tableCoverage: num(page.tableCoverage),
      ...(grids === null && page.gridsUnknown === true ? { gridsUnknown: true as const } : {}),
      ...(size ? { widthPt: size.widthPt, heightPt: size.heightPt } : {}),
      ...(page.rasterCropFrame === true ? { rasterCropFrame: true as const } : {}),
      ...(page.tablePreview === true ? { tablePreview: true as const } : {}),
      ...(region?.success ? { mixedRasterRegion: region.data } : {}),
      ...(invisibleWords !== null ? { invisibleWords } : {}), ...(textLayer !== null ? { textLayer } : {}),
      ...(largestImageCoverage !== null ? { largestImageCoverage } : {}),
      ...(encodings ? { encodings } : {}),
      ...(untrustedTables !== null ? { untrustedTables } : {}) });
  }
  return out;
}

/**
 * Whole-file reasons the layout walker leaves every page of a file unknown for (worker/scripts/pdf_layout_facts.py: a page
 * tree that does not check out, and the other failures that stop a file before any page). A provider reports one as the
 * payload's `walkerUnknown` ({ reason, pages }); any other slug is counted as `other`. Counters only, never document content.
 */
export const LAYOUT_WALKER_UNKNOWN_REASONS = [
  "page-tree-count", "page-tree-shared", "page-tree-kid", "tree-depth", "tree-size", "no-page-tree", "no-pages", "page-index",
  "page-tree-error", "encrypted", "unreadable", "no-catalog", "time-budget",
] as const;
export type LayoutWalkerUnknownReason = (typeof LAYOUT_WALKER_UNKNOWN_REASONS)[number] | "other";
export interface LayoutWalkerUnknown { reason: LayoutWalkerUnknownReason; pages: number }

/**
 * The walker's whole-file failure a pdf-layout-facts@1 payload reports (`walkerUnknown`), or undefined when it reports none
 * or a malformed one. `pages` is the pages it left unknown, bounded by `maxPage`. Telemetry only: routing reads the pages.
 */
export function pageLayoutWalkerUnknown(payload: unknown, maxPage = 100_000): LayoutWalkerUnknown | undefined {
  const root = payload as { version?: unknown; walkerUnknown?: unknown } | null;
  if (!root || typeof root !== "object" || root.version !== "pdf-layout-facts@1") return undefined;
  const value = root.walkerUnknown as { reason?: unknown; pages?: unknown } | null | undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const pages = value.pages;
  if (typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1 || pages > maxPage) return undefined;
  const reason = (LAYOUT_WALKER_UNKNOWN_REASONS as readonly unknown[]).includes(value.reason) ? value.reason as LayoutWalkerUnknownReason : "other";
  return { reason, pages };
}
