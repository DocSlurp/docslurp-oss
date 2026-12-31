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

describe("scan equation layout", () => {
  it("finds displayed equations in a transcript that lost its operators", () => {
    const layout = scanEquationLayout(SCANNED_DERIVATION)!;
    expect(layout.lines).toBe(12);
    expect(layout.fragmentLines).toBeGreaterThanOrEqual(4);
    expect(layout.relationLines).toBeGreaterThanOrEqual(2);
    expect(scanHasEquationLayout(SCANNED_DERIVATION)).toBe(true);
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

  it("stays linear on hostile input", () => {
    const started = performance.now();
    scanHasEquationLayout(("= ".repeat(30) + "\n").repeat(1000));
    scanHasEquationLayout("a".repeat(63_000));
    latexMathSpans("$".repeat(60_000));
    latexMathSpans("\\(".repeat(30_000));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("counts LaTeX spans and not prices", () => {
    expect(latexMathSpans("Heat $q = m c \\Delta T$ and\n$$P = VI$$\nthen \\(x^2\\) and \\[y=1\\]")).toBe(4);
    expect(latexMathSpans("Jackets cost $400 and GPUs cost $1,250 each.")).toBe(0);
    expect(latexMathSpans("No math here.")).toBe(0);
  });
});
