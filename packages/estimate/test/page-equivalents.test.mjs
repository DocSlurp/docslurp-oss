// The profile's page equivalents must be what billing will measure: the shared functions core bills with
// (packages/shared/src/page-equivalents.ts) applied to the text extraction would keep (characters only) and the pixels a
// reader reads (the page at 300 dpi under the default read cap), so an upload quote matches the bill.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { billedPagePageEquivalents, DENSE_PAGE_EQUIVALENTS, pagedTextEquivalents, pageEquivalents, pageTextEquivalents, readAreaEquivalentsPt } from "@docslurp/shared";

import { createEstimator } from "../js/index.mjs";

const estimator = await createEstimator();

/** A one-page PDF: Helvetica text blocks on a page of `width` x `height` points. */
function pdf(blocks, width = 612, height = 792) {
  const content = blocks.map(({ lines, perLine, size, mode = 0, x = 72, y = height - 72 }) => {
    let text = `BT /F1 ${size} Tf ${mode} Tr ${size * 1.2} TL ${x} ${y} Td\n`;
    for (let line = 0; line < lines; line += 1) text += `(${"x".repeat(perLine)}) Tj T*\n`;
    return `${text}ET`;
  }).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let body = "%PDF-1.7\n";
  const offsets = [];
  objects.forEach((object, index) => { offsets.push(body.length); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/** The text extraction keeps for these blocks (each line its own line; tiny glyphs capped, off-page lines dropped). */
function extractedText(blocks, height) {
  let tinyKept = 0;
  const lines = [];
  for (const { lines: count, perLine, size, y = height - 72 } of blocks) {
    for (let line = 0; line < count; line += 1) {
      if (y - line * size * 1.2 < 0) continue; // below the MediaBox: dropped
      let glyphs = perLine;
      if (size < 3) { glyphs = Math.min(glyphs, 50_000 - tinyKept); tinyKept += glyphs; }
      if (glyphs > 0) lines.push("x".repeat(glyphs));
    }
  }
  return lines.join("\n");
}

const cases = [
  { name: "an ordinary page", blocks: [{ lines: 40, perLine: 60, size: 11 }] },
  { name: "0.1 pt text", blocks: [{ lines: 400, perLine: 100, size: 0.1 }] },
  { name: "0.1 pt text over the tiny-glyph limit", blocks: [{ lines: 700, perLine: 100, size: 0.1 }] },
  { name: "invisible 3 pt text", blocks: [{ lines: 10, perLine: 50, size: 11 }, { lines: 200, perLine: 100, size: 3, mode: 3, y: 760 }] },
  { name: "many short lines", blocks: [{ lines: 600, perLine: 3, size: 1 }] },
  { name: "text running off the page", blocks: [{ lines: 200, perLine: 80, size: 11 }] },
  { name: "an A4 page", blocks: [{ lines: 2, perLine: 20, size: 11 }], width: 595, height: 842 },
  { name: "a page just over the one-page ceiling", blocks: [{ lines: 2, perLine: 20, size: 11 }], width: 600, height: 866 },
  { name: "a tabloid page", blocks: [{ lines: 2, perLine: 20, size: 11 }], width: 792, height: 1_224 },
  { name: "a 200-inch page", blocks: [{ lines: 2, perLine: 20, size: 11 }], width: 14_400, height: 14_400 },
  { name: "two pages of text on one page", blocks: [{ lines: 70, perLine: 100, size: 5 }] },
  { name: "three pages of text on one page", blocks: [{ lines: 105, perLine: 100, size: 5 }] },
  { name: "four pages of text on one page", blocks: [{ lines: 140, perLine: 100, size: 4 }] },
  { name: "a twice-Letter page with little text", blocks: [{ lines: 3, perLine: 40, size: 11 }], width: 792, height: 1_224 },
  { name: "a twice-Letter page with three pages of text", blocks: [{ lines: 105, perLine: 100, size: 5 }], width: 792, height: 1_224 },
];

describe("fair counts (audit 2026-12-07): the quote ignores line breaks and the page box", () => {
  it("a twice-Letter page with little text counts 1 under every allowance (before: 2)", () => {
    const bytes = pdf([{ lines: 3, perLine: 40, size: 11 }], 792, 1_224);
    const profile = estimator.profile({ name: "tabloid.pdf", size: bytes.length }, bytes);
    assert.deepEqual(profile.pdf.pageEquivalentsByAllowance, [1, 1, 1]);
  });
  it("600 short lines (about 2,400 characters) count 1, where the line rule counted 10", () => {
    const blocks = [{ lines: 600, perLine: 3, size: 1 }];
    const bytes = pdf(blocks);
    const profile = estimator.profile({ name: "lines.pdf", size: bytes.length }, bytes);
    assert.equal(pageTextEquivalents(extractedText(blocks, 792)), 10);
    assert.equal(profile.pdf.sampledTextEquivalents, 1);
    assert.deepEqual(profile.pdf.pageEquivalentsByAllowance, [1, 1, 1]);
  });
  it("a truly dense page still quotes its volume", () => {
    const blocks = [{ lines: 160, perLine: 100, size: 4 }];
    const bytes = pdf(blocks);
    const profile = estimator.profile({ name: "dense.pdf", size: bytes.length }, bytes);
    assert.equal(profile.pdf.sampledTextEquivalents, 5);
    assert.deepEqual(profile.pdf.pageEquivalentsByAllowance, [5, 5, 5]);
  });
});

describe("profile page equivalents match the shared billing functions", () => {
  for (const { name, blocks, width = 612, height = 792 } of cases) {
    it(name, () => {
      const bytes = pdf(blocks, width, height);
      const profile = estimator.profile({ name: "case.pdf", size: bytes.length }, bytes);
      const text = pagedTextEquivalents(extractedText(blocks, height));
      const area = readAreaEquivalentsPt(width, height);
      const expected = pageEquivalents(text, area);
      assert.equal(profile.pdf.sampledTextEquivalents, text, "text equivalents");
      assert.equal(profile.pdf.areaEquivalentsPerPage.findIndex((pages) => pages === 1) + 1, area, "area equivalents");
      assert.equal(profile.pdf.sampledPageEquivalents, expected, "page equivalents");
      assert.equal(profile.pdf.densePages, text > DENSE_PAGE_EQUIVALENTS ? 1 : 0, "dense");
      // The dense-page allowance applies to text only; area always counts (core billedPagePageEquivalents).
      const byAllowance = [1, 2, 3].map((allowance) => billedPagePageEquivalents(text, area, allowance));
      assert.deepEqual(profile.pdf.pageEquivalentsByAllowance, byAllowance, "page equivalents by allowance");
      assert.deepEqual(profile.pdf.maxPageEquivalentsByAllowance, byAllowance, "largest page by allowance");
      assert.deepEqual([profile.pdf.maxPageWidthPt, profile.pdf.maxPageHeightPt], [width, height]);
    });
  }
});

describe("an uploaded image is one page on every option (owner decision 2026-12-07)", () => {
  it("a giant image quotes 1 page and carries no page equivalents", async () => {
    const { deflateSync } = await import("node:zlib");
    const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (bytes) => { let x = 0xffffffff; for (const b of bytes) x = table[(x ^ b) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => {
      const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type), data]);
      const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
      return Buffer.concat([length, body, sum]);
    };
    const [width, height] = [4_000, 6_000];
    const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8;
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
      chunk("IDAT", deflateSync(Buffer.alloc((width + 1) * height))), chunk("IEND", Buffer.alloc(0))]);
    const profile = estimator.profile({ name: "newspaper.png", size: png.length }, new Uint8Array(png));
    assert.equal(profile.kind, "image");
    assert.equal(profile.pages, 1);
    assert.equal(profile.pdf, undefined);
  });
});
