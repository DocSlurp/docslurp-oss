import { describe, expect, it } from "vitest";

import { collapseRunawayRepeats } from "../lib/runaway-repeats.js";

describe("collapseRunawayRepeats", () => {
  it.each([
    ["checkboxes in a cell", `<td>${"☐ ".repeat(1_000)}</td><td></td>`, "<td>☐ ☐ ☐ </td><td></td>"],
    ["zeros after an amount", `Deduct $1${"0".repeat(4_000)}</td>`, "Deduct $1000…</td>"],
    ["a LaTeX command", `= 2${"\\cdots".repeat(1_800)}$`, "= 2\\cdots\\cdots\\cdots$"],
    ["one word", `General for ${"the, ".repeat(2_000)}\n\n## Invite us in`, "General for the, the, the,… \n\n## Invite us in"],
    ["a word in another script", `${"ئوقۇغۇچى ".repeat(500)}end`, "ئوقۇغۇچى ئوقۇغۇچى ئوقۇغۇچى… end"],
    ["a table separator", `|a|\n|${"-".repeat(1_500)}|\n|1|`, "|a|\n|---|\n|1|"],
  ])("cuts a loop and keeps the rest of the page: %s", (_label, input, expected) => {
    const result = collapseRunawayRepeats(input);
    expect(result.text).toBe(expected);
    expect(result.removedChars).toBe(input.length - expected.length);
  });

  it.each([
    ["dot leaders", `Contents ${".".repeat(190)} 12`],
    ["a form rule", "_".repeat(300)],
    ["a row of real checkboxes", "☐ ".repeat(60)],
    ["empty table cells", `<table><tr>${"<td></td>".repeat(400)}</tr></table>`],
    ["cells holding the same value", `<tr>${"<td>0</td>".repeat(400)}</tr>`],
    ["empty Markdown cells", "| ".repeat(600)],
    ["blank lines and spaces", `a${" ".repeat(900)}b${"\n".repeat(900)}c`],
    ["ordinary prose", "Every GPU ships with one leather jacket. ".repeat(60)],
  ])("leaves %s alone", (_label, input) => {
    expect(collapseRunawayRepeats(input)).toEqual({ text: input, removedChars: 0 });
  });

  it("stays linear on a very long loop", () => {
    const began = performance.now();
    expect(collapseRunawayRepeats("ab".repeat(1_000_000)).text).toBe("ababab…");
    expect(performance.now() - began).toBeLessThan(3_000);
  });
});
