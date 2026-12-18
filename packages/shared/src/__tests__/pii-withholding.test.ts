import { describe, expect, it } from "vitest";

import { PII_DETECTOR_VALIDATION, piiPatternTypeSchema, scanForPii } from "../pii.js";
import {
  describePiiCategories,
  filterPiiWithheldHits,
  isPageImageWithheld,
  isPageWithheld,
  isPiiWithheldPlaceholder,
  markdownSections,
  pageOffsets,
  pagesOfMatch,
  PII_CATEGORY_LABELS,
  PII_WITHHELD_SECTION_TEXT,
  piiCategoryIds,
  piiPlaceholderTypes,
  piiPolicyWithholds,
  piiScanIncomplete,
  piiWithheldPageMessage,
  piiWithheldPageText,
  piiWithheldSummary,
  piiWithholding,
  withheldPageOfSlot,
  withheldPages,
  withholdTextPages,
  withholdTextSections,
  withoutPendingScan,
  type PiiWithholding,
} from "../pii-withholding.js";

const pages = (list: number[]): PiiWithholding => ({ scope: "pages", pages: new Set(list) });

describe("piiWithholding (fail closed)", () => {
  it("reads page, section and document scopes", () => {
    expect(piiWithholding({ status: "completed", metadata: { pii: { scope: "pages", withheldPages: [3, 7] } } }))
      .toEqual({ scope: "pages", pages: new Set([3, 7]) });
    expect(piiWithholding({ status: "completed", metadata: { pii: { scope: "sections", withheldSectionCount: 2 } } }))
      .toEqual({ scope: "sections", sectionCount: 2 });
    expect(piiWithholding({ status: "pii_blocked", metadata: {} }).scope).toBe("document");
    expect(piiWithholding({ status: "completed", metadata: null }).scope).toBe("none");
    expect(piiWithholding({ status: "completed", metadata: { pii: { action: "flag_for_review", matchCount: 2 } } }).scope).toBe("none");
  });

  it("withholds the whole document on malformed or unknown outcomes", () => {
    for (const metadata of [
      { pii: { scope: "pages", withheldPages: [] } },
      { pii: { scope: "pages", withheldPages: ["3"] } },
      { pii: { scope: "pages", withheldPages: [0] } },
      { pii: { scope: "pages", withheldPages: [1.5] } },
      { pii: { scope: "pages" } },
      { pii: { scope: "pages-v2", withheldPages: [1] } },
      { pii: { withheldPages: [1] } },
      { pii: { blocked: true, scope: "pages", withheldPages: [1] } },
      { pii: "pages" },
      { pii: [1] },
      "metadata",
    ]) {
      expect(piiWithholding({ status: "completed", metadata }).scope, JSON.stringify(metadata)).toBe("document");
    }
  });
});

describe("isPageWithheld", () => {
  it("withholds only the listed pages; a span is withheld when any page of it is", () => {
    const w = pages([7]);
    expect(isPageWithheld(w, 6)).toBe(false);
    expect(isPageWithheld(w, 7)).toBe(true);
    expect(isPageWithheld(w, [6, 7])).toBe(true);
    expect(isPageWithheld(w, [5, 6])).toBe(false);
  });
  it("a hit without a page on a page-scoped document is withheld", () => {
    expect(isPageWithheld(pages([2]), null)).toBe(true);
    expect(isPageWithheld(pages([2]), undefined)).toBe(true);
    expect(isPageWithheld(pages([2]), [])).toBe(true);
    expect(isPageWithheld(pages([2]), [1, null])).toBe(true);
    expect(isPageWithheld({ scope: "none" }, null)).toBe(false);
  });
  it("document scope withholds everything", () => {
    expect(isPageWithheld({ scope: "document", reason: "x" }, 1)).toBe(true);
    expect(withheldPages({ scope: "document", reason: "x" })).toBe("all");
  });
});

describe("slot pages", () => {
  it("names the page of page images, renders and figures, and nothing else", () => {
    expect(withheldPageOfSlot("page-4")).toBe(4);
    expect(withheldPageOfSlot("doc-1:page-12")).toBe(12);
    expect(withheldPageOfSlot("raster-v3-reader-120dpi-page-9")).toBe(9);
    expect(withheldPageOfSlot("raster-v2-reader-page-2")).toBe(2);
    expect(withheldPageOfSlot("doppler-figure:p7.2")).toBe(7);
    expect(withheldPageOfSlot("doc-1:doppler-figure:p11.g0")).toBe(11);
    for (const slot of ["markdown", "canonical-document", "doppler-figures", "images", "doppler-figure:bogus", "page-0", "pages-3", "doppler-markdown"]) {
      expect(withheldPageOfSlot(slot), slot).toBeNull();
    }
  });
});

describe("page attribution", () => {
  const text = "page one\fpage two 123-45-6789\fpage three";
  it("places offsets on pages and a match spanning a break on both", () => {
    const offsets = pageOffsets(text, 3);
    expect(offsets).not.toBeNull();
    const at = text.indexOf("123");
    expect(pagesOfMatch(offsets, at, 11)).toEqual([2]);
    const spanning = text.indexOf("two");
    expect(pagesOfMatch(offsets, spanning, text.indexOf("three") - spanning + 2)).toEqual([2, 3]);
  });
  it("unknown when page breaks do not match the page count", () => {
    expect(pageOffsets("no breaks here", 3)).toBeNull();
    expect(pagesOfMatch(pageOffsets("a\fb", 5), 0, 1)).toBeNull();
    expect(pageOffsets("a\fb\f\f", 2)).toEqual([{ start: 0, end: 1 }, { start: 2, end: 3 }]);
  });

  it("preserves page-break ownership and attributes matches across many pages", () => {
    const offsets = pageOffsets("a\f\fb", 3);
    expect(pagesOfMatch(offsets, 1, 2)).toEqual([1, 2]);
    expect(pagesOfMatch(offsets, 2, 2)).toEqual([2, 3]);
    expect(pagesOfMatch(offsets, 2, NaN)).toBeNull();
    const count = 12_000;
    const many = pageOffsets(Array.from({ length: count }, (_, index) => `Page ${index + 1}`).join("\f"), count)!;
    expect(many.map((range) => pagesOfMatch(many, range.start, 1)?.[0]))
      .toEqual(Array.from({ length: count }, (_, index) => index + 1));
  });
  it("replaces withheld pages with a placeholder and leaves the rest", () => {
    const out = withholdTextPages(text, new Set([2]));
    expect(out.split("\f")).toEqual(["page one", piiWithheldPageText(2), "page three"]);
    expect(out).not.toContain("123-45-6789");
    expect(isPiiWithheldPlaceholder(piiWithheldPageText(2))).toBe(true);
    expect(isPiiWithheldPlaceholder(` ${PII_WITHHELD_SECTION_TEXT}\n`)).toBe(true);
    expect(isPiiWithheldPlaceholder("page one")).toBe(false);
  });
});

describe("sections (unpaged)", () => {
  it("withholds the heading section holding the match", () => {
    const text = "# Intro\nHello.\n\n# Payroll\nSSN 123-45-6789 here.\n\n# Outro\nBye.\n";
    const at = text.indexOf("123");
    const result = withholdTextSections(text, [{ charOffset: at, length: 11 }]);
    expect(result.withheldSectionCount).toBe(1);
    expect(result.text).toContain("# Intro\nHello.");
    expect(result.text).toContain("# Outro\nBye.");
    expect(result.text).toContain(PII_WITHHELD_SECTION_TEXT);
    expect(result.text).not.toContain("Payroll");
    expect(result.text).not.toContain("123-45-6789");
  });
  it("falls back to paragraphs without headings", () => {
    const text = "First para.\n\nSecond 123-45-6789 para.\n\nThird para.";
    expect(markdownSections(text)).toHaveLength(3);
    const result = withholdTextSections(text, [{ charOffset: text.indexOf("123"), length: 11 }]);
    expect(result.text).toContain("First para.");
    expect(result.text).toContain("Third para.");
    expect(result.text).not.toContain("123-45-6789");
  });
  it("a match it cannot locate withholds everything", () => {
    const result = withholdTextSections("short", [{ charOffset: 500, length: 3 }]);
    expect(result.text).toBe(PII_WITHHELD_SECTION_TEXT);
  });

  it("combines overlapping and out-of-order matches across uneven sections", () => {
    const rows = Array.from({ length: 4_096 }, (_, i) => `# Section ${i}\n${"Notes ".repeat(i % 5 + 1)}\n\n`);
    const text = rows.join("");
    const sections = markdownSections(text);
    const matches = sections.flatMap((section, index) => index % 4 === 1
      ? [{ charOffset: section.start, length: sections[index + 1]!.end - section.start },
        { charOffset: section.start + 1, length: 1 }]
      : []).reverse();
    const result = withholdTextSections(text, [...matches, { charOffset: 0, length: NaN }]);
    expect(result.withheldSectionCount).toBe(2_048);
    expect(result.text).toBe(rows.map((row, i) => i % 4 === 1 || i % 4 === 2
      ? `${PII_WITHHELD_SECTION_TEXT} \n\n` : row).join(""));
  });
});

describe("filterPiiWithheldHits", () => {
  const hit = (documentId: string, pageNumber: number | null, pageNumbers: number[] = [], source = "document") =>
    ({ citation: { source, documentId, pageNumber, pageNumbers } });
  const withholdings = new Map<string, PiiWithholding>([
    ["doc-a", pages([7])],
    ["doc-b", { scope: "none" }],
    ["doc-c", { scope: "document", reason: "pii-blocked" }],
  ]);
  it("drops withheld pages, page-less hits of page-scoped documents and blocked documents; keeps the rest", () => {
    const hits = [
      hit("doc-a", 6), hit("doc-a", 7), hit("doc-a", null, [6, 7]), hit("doc-a", null), hit("doc-a", 8),
      hit("doc-b", null), hit("doc-c", 1), hit("doc-unknown", 1), hit("doc-c", null, [], "community_summary"),
    ];
    const { kept, dropped } = filterPiiWithheldHits(hits, withholdings);
    expect(kept).toEqual([hit("doc-a", 6), hit("doc-a", 8), hit("doc-b", null), hit("doc-c", null, [], "community_summary")]);
    expect(dropped).toBe(5);
  });
});

describe("piiWithheldSummary", () => {
  it("says how many pages and which, never content", () => {
    expect(piiWithheldSummary(pages([7, 3])).message).toBe("2 pages withheld for privacy (pages 3, 7)");
    expect(piiWithheldSummary(pages([3])).withheldPages).toEqual([3]);
    expect(piiWithheldSummary({ scope: "document", reason: "x" }, 3).withheldPages).toEqual([1, 2, 3]);
    expect(piiWithheldSummary({ scope: "none" }).message).toBeNull();
  });
});

describe("PII categories and recorded types", () => {
  const doc = (pii: unknown, status = "completed") => ({ status, metadata: { pii } });

  it("labels every detector category, and none names a vendor", () => {
    for (const id of piiPatternTypeSchema.options) {
      expect(PII_CATEGORY_LABELS[id], id).toMatch(/^an? [a-zA-Z' ]+$/);
      expect(PII_CATEGORY_LABELS[id]).not.toMatch(/openai|anthropic|github|aws|amazon|stripe|slack|google/i);
      expect(PII_DETECTOR_VALIDATION[id], id).toMatch(/^(checksum|structure|context|format)$/);
    }
  });

  it("describes categories in a stable order, each label once", () => {
    expect(describePiiCategories(["email", "credit-card"])).toBe("a payment card number and an email address");
    expect(describePiiCategories(["openai-api-key", "stripe-api-key", "jwt", "ssn"])).toBe("a Social Security number, an API key and an access token");
    expect(describePiiCategories([])).toBeNull();
    expect(piiCategoryIds(["email", "not-a-category", 7, "email"])).toEqual(["email"]);
    expect(piiCategoryIds("email")).toEqual([]);
  });

  it("reads back placeholder categories and refuses spoofed placeholders", () => {
    const text = piiWithheldPageText(3, ["email", "credit-card"]);
    expect(text).toBe("[Page 3 withheld by the project's privacy policy: contains a payment card number and an email address]");
    expect(isPiiWithheldPlaceholder(text)).toBe(true);
    expect(piiPlaceholderTypes(text)).toEqual(["credit-card", "email"]);
    const legacy = "[Page 3 withheld by the project's privacy policy]";
    expect(piiWithheldPageText(3)).toBe(legacy);
    expect(isPiiWithheldPlaceholder(legacy)).toBe(true);
    expect(piiPlaceholderTypes(legacy)).toEqual([]);
    expect(isPiiWithheldPlaceholder("[Page 3 withheld by the project's privacy policy: contains a secret recipe]")).toBe(false);
    expect(piiPlaceholderTypes("[Page 3 withheld by the project's privacy policy: contains 555-0100]")).toBeNull();
    expect(piiPlaceholderTypes("Page 3 is fine")).toBeNull();
    const out = withholdTextPages("a\fb\fc", new Set([2, 3]), new Map([[2, ["phone" as const]]]));
    expect(out.split("\f")).toEqual(["a", piiWithheldPageText(2, ["phone"]), piiWithheldPageText(3)]);
  });

  it("reads per-page types for withheld pages only; malformed type data never changes what is withheld", () => {
    const read = piiWithholding(doc({ scope: "pages", withheldPages: [3, 7], patternTypes: ["email", "ssn"], withheldPageTypes: { "3": ["email"], "7": ["ssn", "bogus"], "9": ["phone"], "x": ["email"] } }));
    expect(read).toEqual({ scope: "pages", pages: new Set([3, 7]), pageTypes: new Map([[3, ["email"]], [7, ["ssn"]]]), types: ["ssn", "email"] });
    for (const bad of [null, "email", ["email"], { "3": "email" }, { "3": [1, 2] }]) {
      const withholding = piiWithholding(doc({ scope: "pages", withheldPages: [3], withheldPageTypes: bad }));
      expect(withholding.scope).toBe("pages");
      expect(withholding.scope === "pages" && [...withholding.pages]).toEqual([3]);
      expect(piiWithheldSummary(withholding).pages).toEqual([{ page: 3, types: [], message: "Page 3 withheld for privacy." }]);
    }
  });

  it("formats generic and category summaries without carrying confidence, basis, matchCount or matched text", () => {
    const legacySummary = piiWithheldSummary(piiWithholding(doc({ scope: "pages", withheldPages: [2] })));
    expect(legacySummary).toEqual({
      scope: "pages", withheldPages: [2], withheldPageCount: 1, withheldSectionCount: 0, types: [],
      pages: [{ page: 2, types: [], message: "Page 2 withheld for privacy." }],
      message: "1 page withheld for privacy (page 2)",
    });
    const blocked = piiWithheldSummary(piiWithholding({ status: "pii_blocked", metadata: {} }), 2);
    expect(blocked.message).toBe("Document withheld for privacy");
    expect(blocked.types).toEqual([]);

    const summary = piiWithheldSummary(piiWithholding(doc({
      scope: "pages", withheldPages: [3, 7], patternTypes: ["credit-card", "email"], withheldPageTypes: { "3": ["credit-card", "email"], "7": ["email"] },
    })));
    expect(summary.pages).toEqual([
      { page: 3, types: [{ id: "credit-card", label: "a payment card number" }, { id: "email", label: "an email address" }], message: "Page 3 withheld: contains a payment card number and an email address." },
      { page: 7, types: [{ id: "email", label: "an email address" }], message: "Page 7 withheld: contains an email address." },
    ]);
    expect(summary.message).toBe("2 pages withheld for privacy (pages 3, 7): contains a payment card number and an email address");
    expect(piiWithheldSummary(piiWithholding(doc({ blocked: true, patternTypes: ["ssn"] }, "pii_blocked")), 2).message)
      .toBe("Document withheld for privacy: contains a Social Security number");
    expect(piiWithheldSummary(piiWithholding(doc({ scope: "sections", withheldSectionCount: 1, patternTypes: ["phone"] }))).message)
      .toBe("1 section withheld for privacy: contains a phone number");
    expect(piiWithheldPageMessage(4, [])).toBe("Page 4 withheld for privacy.");

    const redacted = piiWithheldSummary(piiWithholding(doc({
      scope: "pages", withheldPages: [3], matchCount: 5, patternTypes: ["ssn"], withheldPageTypes: { "3": ["ssn"] },
      findings: [{ pageNumber: 3, confidence: 0.91, validation: "structure" }],
    })));
    expect(JSON.stringify(redacted)).not.toMatch(/confidence|validation|structure|matchCount|0\.91|"5"/);
  });
});

describe("a deferred scan in progress", () => {
  const pending = piiWithholding({ status: "processing", metadata: { pii: { scope: "none", scanPending: true, scannedPages: [1, 2] } } });

  it("serves only scanned pages, text and pixels, and withholds whole-document artifacts until complete", () => {
    expect(isPageWithheld(pending, 1)).toBe(false);
    expect(isPageWithheld(pending, 7)).toBe(true);
    expect(isPageImageWithheld(pending, 7)).toBe(true);
    expect(isPageImageWithheld(pending, 2)).toBe(false);
    expect(isPageWithheld(pending, null)).toBe(true);
    expect(isPageWithheld(pending, [2, 7])).toBe(true);
    expect(piiScanIncomplete(pending)).toBe(true);
    expect(piiScanIncomplete(piiWithholding({ metadata: { pii: { scope: "none" } } }))).toBe(false);
    expect(piiScanIncomplete(piiWithholding({ metadata: {} }))).toBe(false);
  });

  it("combines with withheld pages, fails closed on malformed scanned list, and reports scanning state", () => {
    const pagesWithPending = piiWithholding({ metadata: { pii: { scope: "pages", withheldPages: [2], scanPending: true, scannedPages: [1, 2, 3] } } });
    expect(isPageWithheld(pagesWithPending, 1)).toBe(false);
    expect(isPageWithheld(pagesWithPending, 2)).toBe(true);
    expect(isPageWithheld(pagesWithPending, 4)).toBe(true);
    expect(isPageWithheld(withoutPendingScan(pagesWithPending), 4)).toBe(false);
    expect(isPageWithheld(withoutPendingScan(pagesWithPending), 2)).toBe(true);

    const malformed = piiWithholding({ metadata: { pii: { scanPending: true, scannedPages: "1-3" } } });
    expect(isPageWithheld(malformed, 1)).toBe(true);
    expect(piiScanIncomplete(malformed)).toBe(true);

    const summary = piiWithheldSummary(pending, 10);
    expect(summary.scanPending).toBe(true);
    expect(summary.scope).toBe("none");
    expect(piiWithheldSummary(piiWithholding({ metadata: {} })).scanPending).toBeUndefined();
  });

  it("applies only to withholding and redaction policies", () => {
    expect(piiPolicyWithholds({ enabled: true, patterns: ["ssn"], action: "redact_artifacts" })).toBe(true);
    expect(piiPolicyWithholds({ enabled: true, patterns: ["ssn"], action: "block_indexing" })).toBe(true);
    expect(piiPolicyWithholds({ enabled: true, patterns: ["ssn"], action: "flag_for_review" })).toBe(false);
    expect(piiPolicyWithholds({ enabled: false, patterns: ["ssn"], action: "block_indexing" })).toBe(false);
    expect(piiPolicyWithholds({ enabled: true, patterns: [], action: "block_indexing" })).toBe(false);
    expect(piiPolicyWithholds(null)).toBe(false);
  });

  it("context detectors in Markdown tables find row/column labelled values in linear time", () => {
    const row = "| Field | Value |\n| --- | --- |\n| Passport number | X1234567 |\n| Account number | 12345678901 |\n";
    const column = "| Name | Passport number | Bank account |\n|---|---|---|\n| Jane Roe | X7654321 | 98765432101 |\n";
    const types = (text: string) => scanForPii(text, ["passport", "bank-account"]).map((match) => match.patternType).sort();
    expect(types(row)).toEqual(["bank-account", "passport"]);
    expect(types(column)).toEqual(["bank-account", "passport"]);
    const rows = Array.from({ length: 20_000 }, (_, i) => `| Row ${i} | X${String(1_000_000 + i)} |`).join("\n");
    const big = `| Name | Passport number |\n|---|---|\n${rows}\n`;
    const started = performance.now();
    expect(scanForPii(big, ["passport"])).toHaveLength(20_000);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(types("| Name | Order |\n|---|---|\n| Jane | 12345678901 |\n")).toEqual([]);
  });
});
