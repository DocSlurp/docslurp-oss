import { describe, expect, it } from "vitest";
import { normalizeToolNote } from "./normalize.js";

describe("normalizeToolNote", () => {
  it("names the tool and its availability", () => {
    expect(normalizeToolNote({ binary: "pdfinfo", available: true })).toBe("pdfinfo (available)");
    expect(normalizeToolNote({ binary: "pdfinfo", available: false })).toBe("pdfinfo (missing)");
  });

  it("never carries a path, which the stage-state ownership check would refuse", () => {
    for (const binary of ["/opt/vendor/bin/pdfinfo", "C:\\tools\\pdfinfo", "user-1/session-2/raw/sealed-3-file.pdf"]) {
      const note = normalizeToolNote({ binary, available: true });
      expect(note).not.toMatch(/[\\/]/);
    }
  });
});
