import { describe, expect, it } from "vitest";

import { PAGE_TABLE_GRID_FURNITURE_VISION_PROMPT, PAGE_TABLE_GRID_VISION_PROMPT, postProcessVisionText } from "./vision-model-profiles.js";
import { stripPageFurniture } from "./vision-page-furniture.js";
import { schemaSafePromptKey } from "./vision-runtime.js";

describe("stripPageFurniture", () => {
  it("drops tagged headers, footers and page numbers and keeps the body", () => {
    const page = "<page_header>Annual Report 2025</page_header>\n\n# Results\n\nRevenue grew.\n\n<page_footer>Example Corp</page_footer> <page_number>12</page_number>\n";
    expect(stripPageFurniture(page)).toBe("# Results\n\nRevenue grew.");
  });

  it("leaves untagged text unchanged", () => {
    const page = "# Title\n\nBody with <b>html</b> and a <table><tr><td>1</td></tr></table>\n\n\n\n```\ncode\n```";
    expect(stripPageFurniture(page)).toBe(page);
  });

  it("keeps the text of a page that is only furniture, and of an unclosed tag", () => {
    expect(stripPageFurniture("<page_number>7</page_number>")).toBe("7");
    expect(stripPageFurniture("<page_header>Chapter 2\n\nBody text.")).toBe("Chapter 2\n\nBody text.");
  });

  it("never lets an unclosed tag swallow the body up to a later closing tag", () => {
    const page = "Intro\n<page_number>ii\n\n# Preface\n\nBody.\n\n<page_number>iii</page_number>";
    expect(stripPageFurniture(page)).toBe("Intro\nii\n\n# Preface\n\nBody.");
  });

  it("keeps the line break after an inline tag, and drops a tag's own line", () => {
    expect(stripPageFurniture("Total $500 <page_number>2</page_number>\n# Next")).toBe("Total $500\n# Next");
    expect(stripPageFurniture("Body.\r\n<page_footer>Footer</page_footer>\r\nMore.")).toBe("Body.\r\nMore.");
  });

  it("leaves fenced code as written", () => {
    const page = "<page_header>H</page_header>\n```\na\n\n\n\nb <page_number>1</page_number>\n```";
    expect(stripPageFurniture(page)).toBe("```\na\n\n\n\nb <page_number>1</page_number>\n```");
  });

  it("matches case, multi-line spans, attributes, hyphens and self-closing tags", () => {
    expect(stripPageFurniture("Body.\n\n<PAGE_FOOTER>Line one\nLine two</PAGE_FOOTER>")).toBe("Body.");
    expect(stripPageFurniture("<page_header class=\"x\">H</page_header>\nBody. <page-number>3</page-number> <page_number/>")).toBe("Body.");
  });

  it("is linear on long runs of spaces before a tag", () => {
    const started = performance.now();
    const page = ("| a |" + " ".repeat(1_400) + "|\n").repeat(100) + "<page_number>2</page_number>" + " ".repeat(40_000) + "x";
    expect(stripPageFurniture(page)).not.toContain("<page_number>");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("is linear on a long run of unclosed tags", () => {
    const started = performance.now();
    stripPageFurniture("<page_header>x ".repeat(40_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("page-table-grid-furniture", () => {
  it("is the table-grid prompt with the furniture rule (guards a silent base-prompt edit)", () => {
    expect(PAGE_TABLE_GRID_FURNITURE_VISION_PROMPT).not.toBe(PAGE_TABLE_GRID_VISION_PROMPT);
    expect(PAGE_TABLE_GRID_FURNITURE_VISION_PROMPT).toContain("<page_header>");
    expect(PAGE_TABLE_GRID_VISION_PROMPT).not.toContain("<page_header>");
  });

  it("strips the tags whichever model answered (a fallback read sent GLM's prompt)", () => {
    expect(postProcessVisionText("openai/gpt-6-luna", "<page_header>Report</page_header>\n\nBody.")).toBe("Body.");
    expect(postProcessVisionText("qwen/qwen3-vl-30b-a3b-instruct", "Body. <page_number>4</page_number>")).toBe("Body.");
  });

  it("keeps furniture on schema runs (fields printed only in a header or footer)", () => {
    expect(schemaSafePromptKey("page-table-grid-furniture", { type: "object", properties: {} })).toBe("page-table-grid");
    expect(schemaSafePromptKey("page-table-grid-furniture", null)).toBe("page-table-grid-furniture");
    expect(schemaSafePromptKey("markdown-transcription", { type: "object" })).toBe("markdown-transcription");
  });
});
