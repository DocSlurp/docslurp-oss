// Runs only inside a parser sandbox. Never import this module into the worker.
// raster-ruling.mjs <output.json> <page image>...: decodes each page image (PNG, JPEG or WebP) to greyscale at the probe's
// normalized size and writes the ruling probe's counts per page (pipeline/raster-ruling-guest.ts). No pixels leave.
import sharp from "sharp";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
  rasterRuling, rasterRulingSize, RASTER_RULING_MAX_PAGES, RASTER_RULING_MAX_RESULT_BYTES,
} from "../dist/pipeline/raster-ruling-guest.js";

const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const [output, ...inputs] = process.argv.slice(2);
if (!output || inputs.length === 0 || inputs.length > RASTER_RULING_MAX_PAGES) throw new Error("invalid raster ruling request");
const magic = (bytes) =>
  (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) || // PNG
  (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) || // JPEG
  (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP");
const results = [];
for (const input of inputs) {
  try {
    if ((await stat(input)).size > MAX_IMAGE_BYTES) throw new Error("image exceeds limit");
    const bytes = await readFile(input);
    // Only the page raster formats the pipeline writes; anything else is refused before a decoder sees it.
    if (!magic(bytes)) throw new Error("unsupported image");
    const options = { limitInputPixels: 40_000_000, failOn: "error" };
    const meta = await sharp(bytes, options).metadata();
    if (!meta.width || !meta.height) throw new Error("unsized image");
    const size = rasterRulingSize(meta.width, meta.height);
    const { data, info } = await sharp(bytes, options).greyscale().resize(size.width, size.height, { fit: "fill" }).raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 1) throw new Error("unexpected channels");
    const started = process.cpuUsage();
    const result = rasterRuling(new Uint8Array(data.buffer, data.byteOffset, info.width * info.height), info.width, info.height);
    const cpu = process.cpuUsage(started);
    results.push({ ...result, probeCpuMs: Math.round((cpu.user + cpu.system) / 1000) });
  } catch {
    results.push(null);
  }
}
const text = JSON.stringify(results);
if (Buffer.byteLength(text) > RASTER_RULING_MAX_RESULT_BYTES) throw new Error("raster ruling result exceeds limit");
await writeFile(output, text, { mode: 0o600 });
