import { describe, expect, it } from "vitest";

import { latexMathSpans, scanEquationLayout, scanHasEquationLayout } from "./scan-equation-layout.js";

// A recogniser's read of a scanned page of the MVIDIA handbook's thermal appendix: the fraction bars, radicals and most
// operators are gone, and each displayed equation came back as a few short lines.
const SCANNED_DERIVATION = [
  "MVIDIA EMPLOYEE HANDBOOK 114",
  "Appendix C. Thermal budget of a leather jacket worn beside a rack",
  "(12.) x d x Let x3 = z2",
  "a3 - x3",
  "x = z dx = 2 dz, a = z,",
  "x dx 2 dz 2 sin 1 z",
  "a3 - x3 二 3 a3 z2",
  "3",
  "Let θ = sin−1 x",
  "tan θ 二",
  "1 - sin2 θ",
  "The jacket may not be removed while the rack is under export review.",
].join("\n");

const PURCHASE_ORDER = [
  "MVIDIA PURCHASE ORDER 2026-0417",
  "Ship to: Dock 4, Santa Clara",
  "Qty 12,000",
  "Unit price $1,250.00",
  "Total $15,000,000.00",
  "Leather jackets (black, size M) 400",
  "A",
  "B",
  "Terms: Net 30",
  "Page 1 of 3",
  "Approved by: J. H.",
  "Export classification pending. See handbook section 9.",
].join("\n");

// The same handbook's next page: mostly prose, with four displayed formulas whose exponents came back as attached digits.
const SCANNED_FORMULAS_IN_PROSE = [
  "MVIDIA EMPLOYEE HANDBOOK 115",
  "Appendix D. Derating a rack that shares a room with leather jackets",
  "The power drawn by one shelf follows from its supply voltage and current.",
  "P = V I",
  "A jacket left on the exhaust side stores heat in proportion to its mass.",
  "E = m c2",
  "The time for one lap of the cold aisle is",
  "t = 2 π r / v",
  "and the fan speed after a throttle event satisfies",
  "v2 = u2 + 2 a s",
  "Employees may not use these results to plan a route to the loading dock.",
  "See section 9 for export review of any jacket that has left the aisle.",
].join("\n");

// Ordinary business pages made of letters, numbers and equals signs. None is a page of equations.
const BUSINESS_PAGES: Record<string, string[]> = {
  "size chart": [
    "MVIDIA LEATHER JACKET SIZE CHART", "S = 36", "M = 38", "L = 40", "XL = 42", "A 1", "B 2", "C 3", "D 4", "E 5",
  ],
  "answer key": [
    "MVIDIA EXPORT CONTROL QUIZ ANSWER KEY", "1 A", "2 B", "3 C", "4 D", "5 A", "6 C", "7 B", "8 D", "9 a = b", "10 c > d",
  ],
  "manifest dimensions": [
    "MVIDIA SHIPPING MANIFEST 0417 CRATE 3", "W = 12 kg", "L x W x H", "Q = 3", "L = 60 cm", "H = 40 cm", "D = 12 x 8 x 4 cm",
    "V = 0.2 m3", "T < 40 °C", "L = 40 ± 2 mm", "v = 5 m/s",
  ],
  "code listing": [
    "i = 0", "x = a + b", "y = x * 2", "n = n - 1", "z = x / y", "j = i + 1", "k = j - i", "i += 1", "print(z)",
  ],
  "legend": ["A = 1", "B = 2", "C = 3", "D = 4", "Grades are entered on the export review form."],
  "invoice lines": [
    "MVIDIA INVOICE 2026-0417", "12 x 4,500.00 = 54,000.00", "400 x 310.00 = 124,000.00", "2 x 1,250.00 = 2,500.00",
    "6 x 99.50 = 597.00", "Total = 181,097.00",
  ],
  "phone directory": [
    "MVIDIA SITE DIRECTORY", "Dock 4 (555) 010-1234 x 12", "Legal (555) 010-1235 x 7", "J. H. (555) 010-0001",
    "Export desk (555) 010-1299", "Jacket room (555) 010-1240 x 3",
  ],
  "table of contents": [
    "CONTENTS", "1 Bulk GPU orders ........ 3", "2 Leather jackets ........ 9", "A Export forms ........ 14", "B Extradition ........ 21",
    "A.1 ........ 15", "A.2 ........ 17", "B-1 ........ 22",
  ],
  "word legend": ["A = Approved", "H = Held", "R = Returned", "X = Ask legal", "N = Not applicable", "n/a", "N/A"],
  "checkbox form": [
    "Export review form 9", "[ ] Y [ ] N", "[x] Y [ ] N", "Y / N", "Y / N", "n/a", "n/a", "(a)", "(b)", "Q = 3", "P = 2",
  ],
  "part and grid labels": ["A4", "R2 = 10 kΩ ± 5%", "C1 = 4.7 μF", "Q3", "A-1", "B-2", "40 m2", "A1 = B2", "H1", "Sheet E-101"],
  "another script": ["第二批货物", "二号仓库 A = 1", "x = 二", "二 = 2", "数量 二 = 12", "二二", "Αυτή είναι μια σελίδα = ένα", "α = βήτα"],
};

describe("scan equation layout", () => {
  it("finds displayed equations in a transcript that lost its operators", () => {
    const layout = scanEquationLayout(SCANNED_DERIVATION)!;
    expect(layout.lines).toBe(12);
    expect(layout.fragmentLines).toBeGreaterThanOrEqual(4);
    expect(layout.relationLines).toBeGreaterThanOrEqual(2);
    expect(layout.strongLines).toBeGreaterThanOrEqual(4);
    expect(layout.notationLines).toBeGreaterThanOrEqual(2);
    expect(scanHasEquationLayout(SCANNED_DERIVATION)).toBe(true);
  });

  it("finds a few displayed formulas in a page that is mostly prose", () => {
    expect(scanEquationLayout(SCANNED_FORMULAS_IN_PROSE)).toEqual({ lines: 12, fragmentLines: 4, strongLines: 4, relationLines: 4, notationLines: 3 });
    expect(scanHasEquationLayout(SCANNED_FORMULAS_IN_PROSE)).toBe(true);
  });

  it.each(Object.entries(BUSINESS_PAGES))("does not take a %s for equations", (_name, lines) => {
    expect(scanHasEquationLayout(lines.join("\n"))).toBe(false);
    // Nor when the same lines fill a long page.
    expect(scanHasEquationLayout(Array.from({ length: 6 }, () => lines).flat().join("\n"))).toBe(false);
  });

  it("gives no weight to a letter with a value, a letter beside a number or arithmetic on numbers", () => {
    const counted = (line: string) => scanEquationLayout(line)!;
    for (const line of ["S = 36", "XL = 42", "W = 12 kg", "L = 40 ± 2 mm", "x1 = 10", "9 a = b", "A 1", "1 A", "L x W x H",
      "12 x 4,500.00 = 54,000.00", "2026-12-31", "A+ 12", "N/A", "Y / N", "A-1", "R2", "10 kΩ", "10 kΩ ± 5%", "R2 = 10 kΩ ± 5%"]) {
      expect(counted(line).strongLines, line).toBe(0);
    }
    for (const line of ["S = 36", "A 1", "1 A", "L x W x H", "12 x 4,500.00 = 54,000.00"]) expect(counted(line).fragmentLines, line).toBe(0);
    for (const line of ["a3 - x3", "x + 1", "E = m c2", "P = V I", "tan θ 二", "1 - sin2 θ", "sin x", "√2", "(x-1)/(x+1)"]) {
      expect(counted(line).strongLines, line).toBe(1);
    }
    // A complete one-line statement has no notation of its own; a stacked piece or a lost exponent does.
    expect(counted("x = a + b").notationLines).toBe(0);
    expect(counted("a3 - x3").notationLines).toBe(1);
  });

  it("leaves purchase orders, manifests, prose and lists alone", () => {
    expect(scanHasEquationLayout(PURCHASE_ORDER)).toBe(false);
    expect(scanHasEquationLayout("")).toBe(false);
    const manifest = Array.from({ length: 30 }, (_, i) => `${i + 1} GPU-H${100 + i} 48 1,250.00 60,000.00`).join("\n");
    expect(scanHasEquationLayout(manifest)).toBe(false);
    const prose = Array.from({ length: 20 }, () => "Export controls apply to every bulk GPU order, including orders placed by a friend.").join("\n");
    expect(scanHasEquationLayout(prose)).toBe(false);
    const options = ["Select one:", "a) Ship", "b) Hold", "c) Return", "d) Ask legal", "x", "Signature", "Date 2026-12-31"].join("\n");
    expect(scanHasEquationLayout(options)).toBe(false);
    // One equation in a page of prose is not an equation page.
    expect(scanHasEquationLayout(prose + "\nP = V I\n" + prose)).toBe(false);
  });

  it("never judges authored math, table rows or an oversized page", () => {
    expect(scanHasEquationLayout(SCANNED_DERIVATION + "\n$$x = 1$$")).toBe(false);
    expect(scanHasEquationLayout(SCANNED_DERIVATION + "\n\\frac{a}{b}")).toBe(false);
    const table = "<table>" + "<tr><td>x = 1</td><td>y = 2</td></tr>\n".repeat(12) + "</table>";
    expect(scanEquationLayout(table)!.fragmentLines).toBe(0);
    const piped = Array.from({ length: 12 }, () => "| x = 1 | y = 2 |").join("\n");
    expect(scanHasEquationLayout(piped)).toBe(false);
    expect(scanEquationLayout("x = 1\n".repeat(20_000))).toBeNull();
    expect(scanHasEquationLayout("x = 1\n".repeat(20_000))).toBe(false);
  });

  // Each input below takes a few milliseconds. The limit leaves a slow, loaded machine a wide margin and still fails a
  // quadratic scan, which takes seconds at these sizes.
  const LINEAR_BUDGET_MS = 250;
  const elapsed = (run: () => unknown) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };

  it.each([
    ["relations", ("= ".repeat(30) + "\n").repeat(1000)],
    ["one long word", "a".repeat(63_000)],
    ["operator runs", ("a+".repeat(39) + "\n").repeat(790)],
    ["label runs", ("A-1 ".repeat(20) + "\n").repeat(790)],
    ["unclosed tables", "<table ".repeat(9000)],
    ["closed tables", "<table></table>".repeat(4000)],
    ["tables opened and closed late", "<table>".repeat(4000) + "</table>".repeat(4000)],
  ])("reads a page of %s in linear time", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(64_000);
    expect(elapsed(() => scanHasEquationLayout(text))).toBeLessThan(LINEAR_BUDGET_MS);
  });

  it.each([
    ["dollar signs", "$".repeat(60_000)],
    ["unclosed display brackets", "\\[".repeat(32_000)],
    ["unclosed inline brackets", "\\(".repeat(32_000)],
    ["inline brackets closed once at the end", "\\(".repeat(31_000) + "\\)"],
    ["display brackets closed once at the end", "\\[".repeat(31_000) + "\\]"],
    ["dollar pairs", "$$a".repeat(21_000)],
    ["price-like dollars", "$a".repeat(32_000)],
  ])("counts LaTeX spans in a page of %s in linear time", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(64_000);
    expect(elapsed(() => latexMathSpans(text))).toBeLessThan(LINEAR_BUDGET_MS);
  });

  it("blanks closed tables and keeps the lines around them", () => {
    const text = "x + 1\n<TABLE class=\"t\"><tr><td>a3 - x3</td></tr>\n<tr><td>y + 2</td></tr></table>\nz + 3\n<table><tr><td>w + 4";
    // The unclosed table's row starts with `<`, so it is a structured line; the two lines outside tables are counted.
    expect(scanEquationLayout(text)).toMatchObject({ lines: 3, strongLines: 2 });
  });

  it("counts LaTeX spans and not prices", () => {
    expect(latexMathSpans("Heat $q = m c \\Delta T$ and\n$$P = VI$$\nthen \\(x^2\\) and \\[y=1\\]")).toBe(4);
    expect(latexMathSpans("Jackets cost $400 and GPUs cost $1,250 each.")).toBe(0);
    expect(latexMathSpans("No math here.")).toBe(0);
    // The limits of each span, an escaped dollar, a span broken by a line end, and a bracket that closes after an empty pair.
    expect(latexMathSpans("$$" + "a".repeat(4096) + "$$")).toBe(1);
    expect(latexMathSpans("$$" + "a".repeat(4097) + "$$")).toBe(0);
    expect(latexMathSpans("$" + "a".repeat(512) + "$")).toBe(1);
    expect(latexMathSpans("$" + "a".repeat(513) + "$")).toBe(0);
    expect(latexMathSpans("\\[" + "a".repeat(4097) + "\\] then \\[b\\]")).toBe(1);
    expect(latexMathSpans("\\(" + "a".repeat(2049) + "\\)")).toBe(0);
    expect(latexMathSpans("\\(a\nb\\) \\(c\\)")).toBe(1);
    expect(latexMathSpans("\\$5 and $x$ and $ y $ and $z\n$")).toBe(1);
    expect(latexMathSpans("\\[\\]x\\]")).toBe(1);
    expect(latexMathSpans("$$a$$$$b$$ $c$")).toBe(3);
  });
});
