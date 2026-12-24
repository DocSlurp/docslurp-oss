import { describe, expect, it } from "vitest";

import { classifyAdaptivePage } from "../stages/classify-route.js";
import { encodingRouteFromFlags, parsePageEncodingRoute, pageEncodingRoute } from "./doppler-encoding-facts.js";
import { isMathPage, smartestMathPageReads, TEXT_MATH_CHARS_MIN_BUCKET, TEXT_MATH_CHARS_SIGNAL } from "./math-page-vision.js";

const ON = { DOCSLURP_SMARTEST_MATH_VISION: "on" };
const page = (pageNumber: number, signals: string[], extra: Record<string, unknown> = {}) =>
  ({ pageNumber, signals, ocrDecision: { authorized: false, confidence: 0.9, signals: [] }, route: "straightforward-text", ...extra }) as any;

// A key-equations page of the MVIDIA thermal handbook as its text layer prints it: the fraction bar is gone.
const FLATTENED = "Key Equations\nJacket heat load P = × 100%\nwatts per jacket\njackets per rack\nThe rack fan curve is in Appendix B.";

describe("isMathPage", () => {
  it("is a page with math evidence, never one whose math is carried as source", () => {
    expect(isMathPage(page(1, ["encoding-math:text"]))).toBe(true);
    expect(isMathPage(page(1, ["encoding-math:vision"]))).toBe(false);
    expect(isMathPage(page(1, ["encoding-math:vision", TEXT_MATH_CHARS_SIGNAL]))).toBe(true);
    expect(isMathPage(page(1, [TEXT_MATH_CHARS_SIGNAL]))).toBe(true);
    expect(isMathPage(page(1, [], { route: "formula-heavy" }))).toBe(true);
    expect(isMathPage(page(1, [], { specializedContent: [{ kind: "formula", confidence: 0.8, signals: [] }] }))).toBe(true);
    expect(isMathPage(page(1, ["encoding-math:source", TEXT_MATH_CHARS_SIGNAL]))).toBe(false);
    expect(isMathPage(page(1, ["dense-prose"]))).toBe(false);
    // An OCR-layer scan is the OCR-layer reader's, whatever its layer's characters.
    expect(isMathPage(page(1, ["ocr-layer-scan", TEXT_MATH_CHARS_SIGNAL]))).toBe(false);
    expect(isMathPage(page(1, [], { specializedContent: [{ kind: "source-code", confidence: 0.8, signals: [] }] }))).toBe(false);
  });
});

describe("smartestMathPageReads", () => {
  const pages = [
    page(3, ["encoding-math:text"]), page(1, [TEXT_MATH_CHARS_SIGNAL]), page(2, ["dense-prose"]),
    { ...page(4, ["encoding-math:text"]), ocrDecision: { authorized: true, confidence: 0.9, signals: [] } },
    page(5, ["encoding-math:text"]), page(6, ["encoding-math:text"], { route: "table-heavy" }), page(9, ["encoding-math:text"]),
  ];

  it("selects math pages no read was authorized for, in order, within the page count, minus excluded and table pages", () => {
    expect(smartestMathPageReads(pages, { pageCount: 8, exclude: new Set([5]), env: ON })).toEqual([1, 3]);
  });

  it("honours the per-document cap and the off switch; unset or an unknown setting is off", () => {
    expect(smartestMathPageReads(pages, { pageCount: 8, env: {} })).toEqual([]);
    expect(smartestMathPageReads(pages, { pageCount: 8, env: { ...ON, DOCSLURP_SMARTEST_MATH_VISION_MAX_PAGES: "2" } })).toEqual([1, 3]);
    expect(smartestMathPageReads(pages, { pageCount: 8, env: { ...ON, DOCSLURP_SMARTEST_MATH_VISION_MAX_PAGES: "0" } })).toEqual([]);
    expect(smartestMathPageReads(pages, { pageCount: 8, env: { DOCSLURP_SMARTEST_MATH_VISION: "off" } })).toEqual([]);
    expect(smartestMathPageReads(pages, { pageCount: 8, env: { DOCSLURP_SMARTEST_MATH_VISION: "maybe" } })).toEqual([]);
    expect(smartestMathPageReads(pages, { pageCount: 8, env: { ...ON, DOCSLURP_SMARTEST_MATH_VISION_MAX_PAGES: "lots" } })).toEqual([1, 3, 5]);
  });
});

describe("math set in the body font", () => {
  const counts = (plainUnicodeMath: number) => plainUnicodeMath * 16; // nibble 1 of encodingCounts

  it("keeps Doppler's plainUnicodeMath bucket on the route and through the stored form", () => {
    const verdict = pageEncodingRoute({ failed: false, parseWarnings: [], unusualFeatures: [], mathBits: 0, tableBits: 0, encodingCounts: counts(4) } as any);
    if (verdict.status !== "known") throw new Error(verdict.status);
    expect(verdict.route.plainUnicodeMath).toBe(4);
    expect(verdict.route.math).toBe("none");
    expect(parsePageEncodingRoute(JSON.parse(JSON.stringify(verdict.route)))?.plainUnicodeMath).toBe(4);
    // A route stored before the bucket was kept reads as 0; a malformed one is unknown.
    const { plainUnicodeMath: _dropped, ...older } = verdict.route;
    expect(parsePageEncodingRoute(older)?.plainUnicodeMath).toBe(0);
    expect(parsePageEncodingRoute({ ...verdict.route, plainUnicodeMath: 16 })).toBeUndefined();
  });

  it("marks a page with enough text-font math characters, and only then", () => {
    const at = (bucket: number, flags: Parameters<typeof encodingRouteFromFlags>[0] = []) =>
      classifyAdaptivePage(1, FLATTENED, { routingV2: true, encodings: encodingRouteFromFlags(flags, [], false, 0, bucket) }).signals;
    expect(at(TEXT_MATH_CHARS_MIN_BUCKET)).toContain(TEXT_MATH_CHARS_SIGNAL);
    expect(at(TEXT_MATH_CHARS_MIN_BUCKET - 1)).not.toContain(TEXT_MATH_CHARS_SIGNAL);
    // TeX source on the page: the text layer copies it, so the count is no evidence.
    expect(at(TEXT_MATH_CHARS_MIN_BUCKET, ["actualtext-tex"])).not.toContain(TEXT_MATH_CHARS_SIGNAL);
    expect(classifyAdaptivePage(1, FLATTENED, { routingV2: true }).signals).not.toContain(TEXT_MATH_CHARS_SIGNAL);
  });
});
