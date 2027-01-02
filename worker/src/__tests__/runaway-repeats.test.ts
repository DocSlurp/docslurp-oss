import { describe, expect, it } from "vitest";

import { collapseRunawayRepeats } from "../lib/runaway-repeats.js";

const count = (from: number, length: number, separator: string, step = 1) =>
  Array.from({ length }, (_, index) => from + index * step).join(separator);

describe("collapseRunawayRepeats", () => {
  it.each([
    ["checkboxes in a cell", `<td>${"☐ ".repeat(1_000)}</td><td></td>`, "<td>☐ ☐ ☐ </td><td></td>"],
    ["zeros after an amount", `Deduct $1${"0".repeat(4_000)}</td>`, "Deduct $1000…</td>"],
    ["a LaTeX command", `= 2${"\\cdots".repeat(1_800)}$`, "= 2\\cdots\\cdots\\cdots$"],
    ["one word", `General for ${"the, ".repeat(2_000)}\n\n## Invite us in`, "General for the, the, the,… \n\n## Invite us in"],
    ["a word in another script", `${"ئوقۇغۇچى ".repeat(500)}end`, "ئوقۇغۇچى ئوقۇغۇچى ئوقۇغۇچى… end"],
    ["a table separator", `|a|\n|${"-".repeat(1_500)}|\n|1|`, "|a|\n|---|\n|1|"],
    ["counting up", `Item: ${count(1, 1_038, "-")}\n\n<table><tr><td>1</td></tr></table>`, "Item: 1-2-3…\n\n<table><tr><td>1</td></tr></table>"],
    ["a count that stops inside a number", `${count(1, 1_038, "-")}-103\n\nTotal`, "1-2-3…\n\nTotal"],
    ["counting with spaces", `No. ${count(7, 400, ", ")} Total 12`, "No. 7, 8, 9… Total 12"],
    ["counting down in tens", `${count(9_000, 400, " ", -10)} end`, "9000 8990 8980… end"],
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
    ["a printed number line", count(1, 200, " ")],
    ["a list of years", count(1900, 128, ", ")],
    ["numbered lines", count(1, 600, "\n")],
    ["numbered table cells", `<tr><td>${count(1, 600, "</td><td>")}</td></tr>`],
    ["numbered Markdown cells", `| ${count(1, 600, " | ")} |`],
    ["numbers that do not count", Array.from({ length: 600 }, (_, index) => (index * 7919) % 1_000).join(" ")],
    ["ordinary prose", "Every GPU ships with one leather jacket. ".repeat(60)],
  ])("leaves %s alone", (_label, input) => {
    expect(collapseRunawayRepeats(input)).toEqual({ text: input, removedChars: 0 });
  });

  it("cuts every count on a page, and one that follows a repeat", () => {
    const input = `${count(1, 400, " ")} a ${count(1, 400, "-")} b ${"☐ ".repeat(1_000)}c`;
    expect(collapseRunawayRepeats(input).text).toBe("1 2 3… a 1-2-3… b ☐ ☐ ☐ c");
  });

  it("stays linear on very long digits and counts", () => {
    const began = performance.now();
    collapseRunawayRepeats("12 ".repeat(300_000) + Array.from({ length: 300_000 }, (_, index) => index).join("-"));
    expect(performance.now() - began).toBeLessThan(3_000);
  });

  it("stays linear on a very long loop", () => {
    const began = performance.now();
    expect(collapseRunawayRepeats("ab".repeat(1_000_000)).text).toBe("ababab…");
    expect(performance.now() - began).toBeLessThan(3_000);
  });
});
