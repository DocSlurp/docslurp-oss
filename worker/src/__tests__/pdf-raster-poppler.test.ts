import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { CommandExitError, CommandRunner } from "../tools/runner.js";
import type { Document } from "../models.js";

const execute = promisify(execFile);
const available = ["pdfinfo", "pdftoppm", "prlimit"].every(binary => spawnSync(binary, ["--help"]).error === undefined);

/** Authored blank page, not a third-party fixture. Boxes deliberately differ by 20×. */
function pdf(rotation: number, userUnit: number, crop: [number, number], drawing?: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Math.max(2000, crop[0] + 10)} ${Math.max(2000, crop[1] + 20)}] /CropBox [10 20 ${10 + crop[0]} ${20 + crop[1]}] /Rotate ${rotation} /UserUnit ${userUnit} /Resources << >> ${drawing ? "/Contents 4 0 R" : ""} >>`,
    ...(drawing ? [`<< /Length ${Buffer.byteLength(drawing)} >>\nstream\n${drawing}endstream`] : []),
  ];
  let text = "%PDF-1.7\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

describe.skipIf(!available)("real Poppler allocation geometry", () => {
  it.skipIf(spawnSync("cwebp", ["-version"]).error !== undefined)("publishes a square page with Poppler's one-pixel rounding", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "webp-bounds-"));
    try {
      const source = path.join(root, "square.pdf");
      await writeFile(source, pdf(0, 1, [301, 301]));
      const runner = new CommandRunner();
      vi.spyOn(runner, "isAvailable").mockResolvedValue(true);
      // Execute only this test's synthetic input. Production's VM-only guard is tested separately.
      vi.spyOn(runner, "run").mockImplementation(async (plan) => execute(plan.binary, plan.args, { timeout: 15_000 }));
      const putBytes = vi.fn(async (_key: string, _bytes: Buffer, _mimeType: string) => {});
      const storage = { objectSize: async () => null, putBytes, uri: (key: string) => key };
      const sources = { acquire: async () => ({ path: source, release: async () => {} }) } as unknown as PdfSourceCache;
      const cache = new PdfRasterCache(runner, storage, sources, { engine: "pdftoppm" });
      const document = { id: "doc", userId: "user", mimeType: "application/pdf", pageCount: 1 } as Document;
      const [result] = await cache.renderSelectedPages({ document, runId: "run", pageNumbers: [1], maxLongEdgePx: 627, webpEffort: 1 });
      const [, bytes, mimeType] = putBytes.mock.calls[0]!;
      const dimensions = bytes.readUInt32LE(21);
      expect(mimeType).toBe("image/webp");
      expect(result!.widthPx).toBe((dimensions & 0x3fff) + 1);
      expect(result!.heightPx).toBe(((dimensions >>> 14) & 0x3fff) + 1);
      // On Poppler builds that round the short edge up, this fixture produces 628 × 627.
      expect([627, 628]).toContain(result!.widthPx);
      expect(result!.heightPx).toBe(627);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const formats = ["webp", "png", "capacity fallback"] as const;
  for (const format of formats) {
    const skip = format === "webp" && spawnSync("cwebp", ["-version"]).error !== undefined;
    it.skipIf(skip)(`publishes a sub-one-DPI oversized crop via ${format}`, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "webp-sub-dpi-"));
      try {
        const source = path.join(root, "oversized.pdf");
        const drawing = Array.from({ length: 6400 }, (_, i) =>
          `0.${(i * 139) % 997} 0.${(i * 173) % 991} 0.${(i * 227) % 983} rg ${(i % 80) * 4000} ${Math.floor(i / 80) * 4000} 4000 4000 re f\n`).join("");
        await writeFile(source, pdf(0, 1, [320_000, 320_000], drawing));
        const runner = new CommandRunner();
        vi.spyOn(runner, "isAvailable").mockResolvedValue(true);
        if (format === "capacity fallback") {
          // Use the real GNU timeout and Poppler with a deterministic encoder stall and an accelerated guest cutoff.
          await writeFile(path.join(root, "timeout"), '#!/bin/bash\nexec /usr/bin/timeout "$1" 1s "${@:3}"\n', { mode: 0o700 });
          await writeFile(path.join(root, "cwebp"), "#!/bin/bash\nexec sleep 20\n", { mode: 0o700 });
        }
        const plans: Array<{ binary: string; timeoutMs?: number }> = [];
        vi.spyOn(runner, "run").mockImplementation(async (plan) => {
          plans.push(plan);
          try {
            return await execute(plan.binary, plan.args, {
              timeout: 5_000,
              env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
            });
          } catch (error) {
            const code = (error as { code?: unknown }).code;
            if (typeof code === "number") throw new CommandExitError("synthetic raster", code);
            throw error;
          }
        });
        const putBytes = vi.fn(async (_key: string, _bytes: Buffer, _mimeType: string) => {});
        const sources = { acquire: async () => ({ path: source, release: async () => {} }) } as unknown as PdfSourceCache;
        const cache = new PdfRasterCache(runner, { objectSize: async () => null, putBytes, uri: (key) => key }, sources, { engine: "pdftoppm" });
        const document = { id: "doc", userId: "user", mimeType: "application/pdf", pageCount: 1 } as Document;
        const [result] = await cache.renderSelectedPages({
          document, runId: "run", pageNumbers: [1], ...(format !== "png" ? { webpEffort: 1 } : {}),
        });
        expect(putBytes).toHaveBeenCalledTimes(1);
        const [key, bytes, mimeType] = putBytes.mock.calls[0]!;
        expect(result).toMatchObject({ widthPx: 3999, heightPx: 3999 });
        expect(mimeType).toBe(format === "webp" ? "image/webp" : "image/png");
        expect(key).toMatch(format === "webp" ? /\.webp$/ : /\.png$/);
        if (format === "webp") {
          expect(bytes.toString("ascii", 8, 16)).toBe("WEBPVP8L");
        } else {
          expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([3999, 3999]);
        }
        if (format === "capacity fallback") {
          expect(plans.slice(-2).map(plan => plan.binary)).toEqual(["bash", "pdftoppm"]);
          expect(plans.at(-1)!.timeoutMs).toBeLessThan(plans.at(-2)!.timeoutMs!);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }, 12_000);
  }

  it.each([
    { rotation: 0, userUnit: 1, crop: [100, 100] as [number, number], expected: [417, 417] },
    { rotation: 90, userUnit: 1, crop: [100, 200] as [number, number], expected: [834, 417] },
    { rotation: 270, userUnit: 10, crop: [100, 200] as [number, number] },
    { rotation: 0, userUnit: 1, crop: [1900, 1900] as [number, number] },
  ])("renders only the measured crop before allocation ($rotation degrees, UserUnit=$userUnit)", async ({ rotation, userUnit, crop, expected }) => {
    const root = await mkdtemp(path.join(tmpdir(), "poppler-bounds-"));
    try {
      const source = path.join(root, "boxes.pdf");
      await writeFile(source, pdf(rotation, userUnit, crop));
      const runner = new CommandRunner();
      vi.spyOn(runner, "isAvailable").mockResolvedValue(true);
      const plans: string[][] = [];
      vi.spyOn(runner, "run").mockImplementation(async plan => {
        if (plan.binary === "pdftoppm") {
          plans.push(plan.args);
          // A future regression must fail rather than allocate the 8334² MediaBox.
          return execute("prlimit", ["--as=134217728", "--cpu=10", "--", plan.binary, ...plan.args], { timeout: 15_000 });
        }
        return execute(plan.binary, plan.args, { timeout: 15_000 });
      });
      let image: Buffer | undefined;
      const storage = { objectSize: async () => null, putBytes: async (_key: string, bytes: Buffer) => { image = bytes; }, uri: (key: string) => key };
      const sources = { acquire: async () => ({ path: source, release: async () => {} }) } as unknown as PdfSourceCache;
      const cache = new PdfRasterCache(runner, storage, sources, { engine: "pdftoppm" });
      const document = { id: "doc", userId: "user", mimeType: "application/pdf", pageCount: 1 } as Document;
      const [result] = await cache.renderSelectedPages({ document, runId: "run", pageNumbers: [1], dpi: 300 });
      expect(plans).toHaveLength(1);
      expect(plans[0]).toContain("-cropbox");
      expect(plans[0]).toContain("-scale-to");
      expect(result!.widthPx! * result!.heightPx!).toBeLessThanOrEqual(16_000_000);
      expect(Math.max(result!.widthPx!, result!.heightPx!)).toBeLessThanOrEqual(4000);
      if (expected) expect([result!.widthPx, result!.heightPx]).toEqual(expected);
      // Prove actual PNG bytes, rather than trusting only the planned command.
      expect(image!.readUInt32BE(16)).toBe(result!.widthPx);
      expect(image!.readUInt32BE(20)).toBe(result!.heightPx);
      expect((await readFile(source)).subarray(0, 8).toString()).toBe("%PDF-1.7");
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
});
