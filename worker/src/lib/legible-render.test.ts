import { describe, expect, it } from "vitest";

import type { DopplerPageFactsDocument } from "./doppler-page-facts.js";
import {
  LEGIBLE_RENDER_MAX_LONG_EDGE_PX, LegibleRenderConfigurationError, assertLegibleRenderConfiguration, legibleLongEdge,
  legibleRenderEnabled, legibleRenderMaxPages, legibleRenderPlan, legibleRenderTargets,
} from "./legible-render.js";

interface PageConfig {
  widthPt: number;
  heightPt: number;
  chars?: number;
  px?: [number, number];
  coverage?: number;
  warnings?: string[];
}

/** Synthetic page facts: an MVIDIA export manual's pages, described only by size, text count and scan pixels. */
function docFacts(pages: Array<[number, PageConfig]>): DopplerPageFactsDocument {
  return {
    pages: new Map(pages.map(([page, cfg]) => [page, {
      page,
      geometry: { widthPt: cfg.widthPt, heightPt: cfg.heightPt, rotation: 0, userUnit: 1 },
      ...(cfg.chars !== undefined ? { text: { charCount: cfg.chars } } : {}),
      ...(cfg.px ? { images: { items: [{ px: cfg.px, coverage: cfg.coverage ?? 1 }] } } : {}),
      parseWarnings: cfg.warnings ?? [],
      unusualFeatures: [],
    }])),
  } as unknown as DopplerPageFactsDocument;
}

describe("legibleLongEdge", () => {
  it("keeps the default render for an ordinary Letter page of body text", () => {
    // About 3,200 characters on Letter: lines near 13 pt, 27 px at 150 dpi.
    expect(legibleLongEdge({ widthPt: 612, heightPt: 792, textChars: 3_200 })).toBeUndefined();
    // A full two-column page of 9 to 10 pt text stays as it is too.
    expect(legibleLongEdge({ widthPt: 612, heightPt: 792, textChars: 5_500 })).toBeUndefined();
  });

  it("raises a dense fine-print page until its lines reach the legible height, within the edge cap", () => {
    // 8,100 characters on a Letter-sized page: lines near 8.5 pt, under 18 px at 150 dpi.
    const edge = legibleLongEdge({ widthPt: 612, heightPt: 782, textChars: 8_100 });
    expect(edge).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    // A moderately dense small page needs less than the cap.
    const small = legibleLongEdge({ widthPt: 355, heightPt: 580, textChars: 4_000 });
    expect(small).toBeGreaterThan(Math.ceil(580 * 150 / 72) * 1.1);
    expect(small).toBeLessThan(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
  });

  it("never renders a scan above its native pixels", () => {
    // A dense page whose scan is only 1,500 px long: the render stops there.
    expect(legibleLongEdge({ widthPt: 355, heightPt: 580, textChars: 7_000, nativeScanLongEdgePx: 1_500 })).toBe(1_500);
    // A scan with no more pixels than the default render is left alone, however dense its text layer.
    expect(legibleLongEdge({ widthPt: 612, heightPt: 792, textChars: 12_000, nativeScanLongEdgePx: 1_700 })).toBeUndefined();
    expect(legibleLongEdge({ widthPt: 298, heightPt: 200, nativeScanLongEdgePx: 500 })).toBeUndefined();
  });

  it("renders a small-format scan with no text layer at its native pixels, up to the cap", () => {
    expect(legibleLongEdge({ widthPt: 298, heightPt: 200, nativeScanLongEdgePx: 2_480 })).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    expect(legibleLongEdge({ widthPt: 298, heightPt: 200, nativeScanLongEdgePx: 1_200 })).toBe(1_200);
    // A Letter scan with no text evidence keeps the default render: nothing measured says its text is small.
    expect(legibleLongEdge({ widthPt: 612, heightPt: 792, nativeScanLongEdgePx: 3_300 })).toBeUndefined();
  });

  it("honours a reader's smaller edge cap and skips a change under ten percent", () => {
    expect(legibleLongEdge({ widthPt: 612, heightPt: 782, textChars: 8_100 }, { maxLongEdgePx: 1_540 })).toBeUndefined();
    expect(legibleLongEdge({ widthPt: 612, heightPt: 782, textChars: 8_100 }, { maxLongEdgePx: 1_900 })).toBe(1_900);
  });

  it("bounds hostile dimensions and counts", () => {
    // A poster-sized media box already renders at the pixel caps: no target.
    expect(legibleLongEdge({ widthPt: 14_400, heightPt: 14_400, textChars: 5_000_000 })).toBeUndefined();
    // An absurd character count cannot push a page past the cap.
    expect(legibleLongEdge({ widthPt: 612, heightPt: 792, textChars: Number.MAX_SAFE_INTEGER })).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(legibleLongEdge({ widthPt: bad, heightPt: 792, textChars: 9_000 })).toBeUndefined();
      expect(legibleLongEdge({ widthPt: 612, heightPt: 792, textChars: bad })).toBeUndefined();
      expect(legibleLongEdge({ widthPt: 298, heightPt: 200, nativeScanLongEdgePx: bad })).toBeUndefined();
    }
  });
});

describe("legibleRenderTargets", () => {
  it("targets only the pages whose evidence asks for it", () => {
    const facts = docFacts([
      [1, { widthPt: 612, heightPt: 792, chars: 3_200 }],
      [2, { widthPt: 612, heightPt: 782, chars: 8_100 }],
      [3, { widthPt: 298, heightPt: 200, px: [2_480, 1_665] }],
      // A small inset image is not the page's scan.
      [4, { widthPt: 298, heightPt: 200, px: [2_480, 1_665], coverage: 0.2 }],
      // Facts read after a repaired cross-reference table authorize nothing.
      [5, { widthPt: 612, heightPt: 782, chars: 8_100, warnings: ["xref-repaired-earlier"] }],
    ]);
    const targets = legibleRenderTargets(facts, [1, 2, 3, 4, 5, 6], {}, {});
    expect([...(targets ?? new Map()).keys()]).toEqual([2, 3]);
    expect(targets?.get(2)).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
    expect(targets?.get(3)).toBe(LEGIBLE_RENDER_MAX_LONG_EDGE_PX);
  });

  it("returns nothing without facts, when switched off, or past the per-document page cap", () => {
    const dense: PageConfig = { widthPt: 612, heightPt: 782, chars: 8_100 };
    const facts = docFacts([[1, dense], [2, dense], [3, dense]]);
    expect(legibleRenderTargets(undefined, [1], {}, {})).toBeUndefined();
    expect(legibleRenderTargets(facts, [1, 2, 3], {}, { DOCSLURP_LEGIBLE_RENDER: "off" })).toBeUndefined();
    // The cap counts by page position in the document, so every call agrees on which pages it covers.
    const capped = legibleRenderTargets(facts, [1, 2, 3], {}, { DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "2" });
    expect([...(capped ?? new Map()).keys()]).toEqual([1, 2]);
    expect([...(legibleRenderTargets(facts, [3], {}, { DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "2" }) ?? new Map()).keys()]).toEqual([]);
    expect(legibleRenderTargets(facts, [1, 2, 3], {}, { DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "0" })).toBeUndefined();
  });
});

describe("settings", () => {
  it("defaults on, and reads the switch and the page cap", () => {
    expect(legibleRenderEnabled({})).toBe(true);
    expect(legibleRenderEnabled({ DOCSLURP_LEGIBLE_RENDER: "" })).toBe(true);
    expect(legibleRenderEnabled({ DOCSLURP_LEGIBLE_RENDER: " off " })).toBe(false);
    expect(legibleRenderEnabled({ DOCSLURP_LEGIBLE_RENDER: "on" })).toBe(true);
    expect(legibleRenderMaxPages({})).toBe(2_000);
    expect(legibleRenderMaxPages({ DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: " " })).toBe(2_000);
    expect(legibleRenderMaxPages({ DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "150" })).toBe(150);
    expect(legibleRenderMaxPages({ DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "0" })).toBe(0);
    expect(legibleRenderMaxPages({ DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "100000" })).toBe(100_000);
    expect(assertLegibleRenderConfiguration({})).toEqual({ enabled: true, maxPages: 2_000 });
    expect(assertLegibleRenderConfiguration({ DOCSLURP_LEGIBLE_RENDER: "off", DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "40" })).toEqual({ enabled: false, maxPages: 40 });
  });

  // Each of these used to leave the policy on.
  it.each(["false", "0", "no", "OFF", "Off", "disabled", "true", "1", "yes", "ON", "off,", "of"])("refuses DOCSLURP_LEGIBLE_RENDER=%s", (bad) => {
    const env = { DOCSLURP_LEGIBLE_RENDER: bad };
    expect(() => legibleRenderEnabled(env)).toThrow(LegibleRenderConfigurationError);
    expect(() => assertLegibleRenderConfiguration(env)).toThrow(/DOCSLURP_LEGIBLE_RENDER=.* is not valid; set on or off/);
    expect(() => legibleRenderPlan(docFacts([[1, { widthPt: 612, heightPt: 782, chars: 8_100 }]]), {}, env)).toThrow(LegibleRenderConfigurationError);
  });

  // Each of these used to become 2,000 pages.
  it.each(["-1", "1e3", "200000", "100001", "abc", "1.5", "many", "1000000", "+5", "0x10", "2,000", "007", "5 pages", "Infinity", "NaN"])(
    "refuses DOCSLURP_LEGIBLE_RENDER_MAX_PAGES=%s", (bad) => {
      const env = { DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: bad };
      expect(() => legibleRenderMaxPages(env)).toThrow(LegibleRenderConfigurationError);
      expect(() => assertLegibleRenderConfiguration(env)).toThrow(/DOCSLURP_LEGIBLE_RENDER_MAX_PAGES=.* is not valid; set a whole number from 0 to 100000/);
      expect(() => legibleRenderPlan(docFacts([[1, { widthPt: 612, heightPt: 782, chars: 8_100 }]]), {}, env)).toThrow(LegibleRenderConfigurationError);
    });

  it("checks the page cap at startup even when the policy is off, and does not echo a long value", () => {
    expect(() => assertLegibleRenderConfiguration({ DOCSLURP_LEGIBLE_RENDER: "off", DOCSLURP_LEGIBLE_RENDER_MAX_PAGES: "-1" })).toThrow(LegibleRenderConfigurationError);
    const error = (() => { try { legibleRenderEnabled({ DOCSLURP_LEGIBLE_RENDER: "x".repeat(500) }); } catch (caught) { return caught as Error; } })();
    expect(error?.message.length).toBeLessThan(160);
  });
});
