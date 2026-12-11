import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";

/**
 * Genuine encoded page images for render tests: a page with text and rules drawn by an SVG rasterizer and encoded by libpng
 * or libjpeg, of the planned size, then grown to an exact byte size with valid filler (JPEG COM segments before the scan, a
 * PNG tEXt chunk before IEND) so each stays a complete, decodable image. Cached per format and size.
 */
const cache = new Map<string, Promise<Buffer>>();

function encoded(ext: "jpg" | "png", width: number, height: number): Promise<Buffer> {
  const key = `${ext}:${width}x${height}`;
  let image = cache.get(key);
  if (!image) {
    const lines = Array.from({ length: 12 }, (_, i) =>
      `<text x="${Math.round(width * 0.08)}" y="${Math.round(height * (0.1 + i * 0.07))}" font-size="${Math.max(6, Math.round(height / 40))}" fill="#111">MVIDIA order line ${i + 1}</text>`).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/>` +
      `<rect x="${Math.round(width * 0.05)}" y="${Math.round(height * 0.05)}" width="${Math.round(width * 0.9)}" height="${Math.round(height * 0.9)}" fill="none" stroke="#333"/>${lines}</svg>`;
    const page = sharp(Buffer.from(svg)).flatten({ background: "#ffffff" });
    image = (ext === "jpg" ? page.jpeg({ quality: 85, chromaSubsampling: "4:2:0" }) : page.png()).toBuffer();
    cache.set(key, image);
  }
  return image;
}

function padJpeg(image: Buffer, bytes: number): Buffer {
  let pad = bytes - image.length;
  if (pad === 0) return image;
  const sos = image.indexOf(Buffer.from([0xff, 0xda]));
  if (pad < 4 || sos < 0) throw new Error(`cannot pad a ${image.length}-byte JPEG to ${bytes} bytes`);
  const segments: Buffer[] = [];
  const count = Math.ceil(pad / 65_537);
  for (let i = 0; i < count; i += 1) {
    const total = i === count - 1 ? pad : Math.floor(pad / (count - i));
    const segment = Buffer.alloc(total, 0x20);
    segment[0] = 0xff; segment[1] = 0xfe; segment.writeUInt16BE(total - 2, 2);
    segments.push(segment);
    pad -= total;
  }
  return Buffer.concat([image.subarray(0, sos), ...segments, image.subarray(sos)]);
}

function padPng(image: Buffer, bytes: number): Buffer {
  const pad = bytes - image.length;
  if (pad === 0) return image;
  if (pad < 12) throw new Error(`cannot pad a ${image.length}-byte PNG to ${bytes} bytes`);
  const data = Buffer.concat([Buffer.from("Comment\0", "latin1"), Buffer.alloc(pad - 12 - 8, 0x20)]);
  const chunk = Buffer.alloc(pad);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write("tEXt", 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  const iend = image.length - 12;
  return Buffer.concat([image.subarray(0, iend), chunk, image.subarray(iend)]);
}

/** A complete, decodable page image of `width` x `height`, exactly `bytes` long (at least the encoded size). */
export async function renderedPageImage(ext: "jpg" | "png", width: number, height: number, bytes?: number): Promise<Buffer> {
  const image = await encoded(ext, width, height);
  if (bytes === undefined || bytes <= image.length) return image;
  return ext === "jpg" ? padJpeg(image, bytes) : padPng(image, bytes);
}

/** The image with its scan or pixel data removed, structure markers intact: what a header-plus-marker check accepts. */
export function headerOnlyImage(ext: "jpg" | "png", image: Buffer): Buffer {
  if (ext === "png") {
    // Signature and IHDR, then IEND: no IDAT.
    return Buffer.concat([image.subarray(0, 33), image.subarray(image.length - 12)]);
  }
  // Every segment through the scan header, then EOI: no entropy-coded data.
  const sos = image.indexOf(Buffer.from([0xff, 0xda]));
  return Buffer.concat([image.subarray(0, sos + 2 + image.readUInt16BE(sos + 2)), Buffer.from([0xff, 0xd9])]);
}

/** The image cut short in its pixel data, with its end marker put back: structure intact, pixels missing. */
export function truncatedImage(ext: "jpg" | "png", image: Buffer): Buffer {
  return earlyEndedImage(ext, image, 0.5);
}

/**
 * `truncatedImage` keeping only `fraction` of the scan (JPEG) or of the first IDAT's deflate data (PNG), the rest dropped and
 * the end marker put back: what an encoder that stopped early, with its file closed properly, would leave.
 */
export function earlyEndedImage(ext: "jpg" | "png", image: Buffer, fraction: number): Buffer {
  if (ext === "jpg") {
    const sos = image.indexOf(Buffer.from([0xff, 0xda]));
    const scan = sos + 2 + image.readUInt16BE(sos + 2);
    let cut = scan + Math.max(1, Math.floor((image.length - 2 - scan) * fraction));
    while (image[cut - 1] === 0xff) cut -= 1;
    return Buffer.concat([image.subarray(0, cut), Buffer.from([0xff, 0xd9])]);
  }
  // The last IDAT keeps its declared length but its deflate data is cut and re-chunked: the zlib stream ends early.
  const idat = image.indexOf(Buffer.from("IDAT", "latin1")) - 4;
  const length = image.readUInt32BE(idat);
  const kept = Math.max(1, Math.floor(length * fraction));
  const chunk = Buffer.alloc(12 + kept);
  chunk.writeUInt32BE(kept, 0);
  chunk.write("IDAT", 4, "latin1");
  image.copy(chunk, 8, idat + 8, idat + 8 + kept);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + kept)), 8 + kept);
  return Buffer.concat([image.subarray(0, idat), chunk, image.subarray(image.length - 12)]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/**
 * A genuine, decodable white RGB PNG of `width` x `height` (zlib-compressed rows), synchronously; `tag`, when given, rides
 * in a tEXt chunk so a test can tell stored images apart. For fake-VM fixtures that need a real image of a planned size.
 */
export function whitePng(width: number, height: number, tag?: string | Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 0xff);
  row[0] = 0;
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...(tag !== undefined ? [pngChunk("tEXt", Buffer.concat([Buffer.from("Comment\0", "latin1"), Buffer.from(tag)]))] : []),
    pngChunk("IDAT", pixels),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** `whitePng` grown to exactly `bytes` with a tEXt chunk (when it is smaller): still one complete, decodable PNG. */
export function whitePngOfSize(width: number, height: number, bytes: number): Buffer {
  const image = whitePng(width, height);
  return bytes > image.length ? padPng(image, bytes) : image;
}

/** A real 4 x 4 PNG whose IHDR is rewritten to claim `width` x `height`: what a compromised renderer could write. */
export function forgedHeaderPng(width: number, height: number): Buffer {
  const image = whitePng(4, 4);
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return image;
}
