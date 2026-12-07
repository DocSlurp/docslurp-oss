import { describe, expect, it } from "vitest";

import { stripPageFurniture } from "./vision-page-furniture.js";

describe("stripPageFurniture", () => {
  it("drops tagged headers, footers and page numbers and keeps the body", () => {
    const page = "<page_header>Annual Report 2025</page_header>\n\n# Results\n\nRevenue grew.\n\n<page_footer>Example Corp</page_footer> <page_number>12</page_number>\n";
    expect(stripPageFurniture(page)).toBe("# Results\n\nRevenue grew.");
  });

  it("leaves untagged text unchanged", () => {
    const page = "# Title\n\nBody with <b>html</b> and a <table><tr><td>1</td></tr></table>";
    expect(stripPageFurniture(page)).toBe(page);
  });

  it("keeps the text of a page that is only furniture, and of an unclosed tag", () => {
    expect(stripPageFurniture("<page_number>7</page_number>")).toBe("7");
    expect(stripPageFurniture("<page_header>Chapter 2\n\nBody text.")).toBe("Chapter 2\n\nBody text.");
  });

  it("matches tags case-insensitively and spans multi-line footers", () => {
    expect(stripPageFurniture("Body.\n\n<PAGE_FOOTER>Line one\nLine two</PAGE_FOOTER>")).toBe("Body.");
  });
});
