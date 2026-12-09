import { execFile, execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { jpegStructureComplete, pngStructureComplete } from "../pipeline/pdf-asset-cache.js";
import { earlyEndedImage, headerOnlyImage, renderedPageImage, truncatedImage } from "../test/rendered-images.js";
import { CommandRunner, pageRenderFullCheckForced, type PageRenderCheck } from "../tools/runner.js";

/**
 * The page render's in-VM check (scripts/render_check.py, run in the same command as pdftoppm): run here as that command
 * runs, on real Poppler output and on broken images whose structure markers are intact. Needs pdftoppm, python3 with Pillow,
 * ffmpeg and prlimit, as the VM image has; skipped where this machine lacks one.
 */
const run = promisify(execFile);
const has = (command: string, args: string[]) => { try { execFileSync(command, args, { stdio: "ignore" }); return true; } catch { return false; } };
const tools = has("pdftoppm", ["-v"]) && has("python3", ["-c", "import PIL"]) && has("ffmpeg", ["-version"]) && has("prlimit", ["--version"]);
const check = path.join(__dirname, "../../scripts/render_check.py");
const fixture = path.join(__dirname, "../../testdata/pdf-fixtures/encoding-prose-table.pdf");

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const scratch = async () => { const dir = await mkdtemp(path.join(tmpdir(), "render-check-")); dirs.push(dir); return dir; };

async function runCheck(prefix: string, ext: "jpg" | "png", edge: number) {
  try {
    await run("python3", ["-I", "-c", await readFile(check, "utf8"), prefix, ext, String(edge)]);
    return { code: 0, stderr: "" };
  } catch (error) {
    const failed = error as { code?: number; stderr?: string };
    return { code: failed.code ?? -1, stderr: failed.stderr ?? "" };
  }
}

describe.skipIf(!tools)("the page render command checks its own output in the VM", () => {
  it.each(["jpg", "png"] as const)("renders a real %s with pdftoppm and passes the check in one command", async (ext) => {
    const dir = await scratch();
    const plan = await new CommandRunner().renderPdfPageRange(fixture, path.join(dir, "page-1-1"), 1, 1, 150, 1024,
      ...(ext === "jpg" ? [{ format: "jpeg" as const, quality: 85 }] : []));
    await run(plan.binary, plan.args);
    const [file] = await readdir(dir);
    const bytes = await readFile(path.join(dir, file!));
    expect(ext === "jpg" ? jpegStructureComplete(bytes) : pngStructureComplete(bytes)).toBe(true);
  });

  it("fails the command when Poppler wrote nothing", async () => {
    const dir = await scratch();
    expect(await runCheck(path.join(dir, "page-1-1"), "png", 1024)).toMatchObject({ code: 1, stderr: expect.stringMatching(/no page image/) });
  });

  it.each([
    ["jpg", "header only (no scan data)", (b: Buffer) => headerOnlyImage("jpg", b)],
    ["jpg", "truncated scan with EOI put back", (b: Buffer) => truncatedImage("jpg", b)],
    ["jpg", "trailing data after EOI", (b: Buffer) => Buffer.concat([b, Buffer.from([0xff, 0xd9])])],
    ["png", "header only (no IDAT)", (b: Buffer) => headerOnlyImage("png", b)],
    ["png", "truncated deflate data with IEND put back", (b: Buffer) => truncatedImage("png", b)],
    ["png", "trailing data after IEND", (b: Buffer) => Buffer.concat([b, b.subarray(b.length - 12)])],
  ] as const)("refuses a %s %s", async (ext, _name, corrupt) => {
    const dir = await scratch();
    await writeFile(path.join(dir, `page-1-1-1.${ext}`), corrupt(await renderedPageImage(ext, 600, 800)));
    expect((await runCheck(path.join(dir, "page-1-1"), ext, 800)).code).toBe(1);
  });

  it("accepts a real image and refuses one decoded past the planned edge", async () => {
    for (const ext of ["jpg", "png"] as const) {
      const dir = await scratch();
      await writeFile(path.join(dir, `page-1-1-01.${ext}`), await renderedPageImage(ext, 600, 800, 200_000));
      expect(await runCheck(path.join(dir, "page-1-1"), ext, 800)).toEqual({ code: 0, stderr: "" });
      expect(await runCheck(path.join(dir, "page-1-1"), ext, 700)).toMatchObject({ code: 1, stderr: expect.stringMatching(/out of range/) });
    }
  });
});

describe("the host's structural screen (no pixel decoding)", () => {
  it.each(["jpg", "png"] as const)("accepts a real %s and refuses header-only and trailing-data copies", async (ext) => {
    const complete = ext === "jpg" ? jpegStructureComplete : pngStructureComplete;
    const image = await renderedPageImage(ext, 600, 800, 50_000);
    expect(complete(image)).toBe(true);
    expect(complete(headerOnlyImage(ext, image))).toBe(false);
    expect(complete(image.subarray(0, image.length - 2))).toBe(false);
    expect(complete(Buffer.concat([image, image.subarray(image.length - (ext === "jpg" ? 2 : 12))]))).toBe(false);
  });
});

/**
 * When the render command decodes in full (CommandRunner.renderPdfPageRange, PageRenderCheck): the plan's own script, run with a
 * stand-in pdftoppm that writes a given page image (and stderr), and a stand-in prlimit that records that the full decode was
 * started instead of running it.
 */
describe("the page render command decodes in full only on retries and suspect pages", () => {
  async function renderWith(image: Buffer, ext: "jpg" | "png", check: PageRenderCheck, options: { stderr?: string; pages?: number } = {}) {
    const dir = await scratch();
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    const fake = (name: string, body: string) => writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    await fake("pdftoppm", [
      'prefix="${@: -1}"',
      `for i in $(seq 1 ${options.pages ?? 1}); do cp -- "$FIXTURE" "$prefix-$i.$EXT"; done`,
      '[[ -z $STDERR ]] || printf "%s\\n" "$STDERR" >&2',
    ].join("\n"));
    await fake("prlimit", 'touch -- "$MARKER"');
    await writeFile(path.join(dir, "fixture"), image);
    const plan = await new CommandRunner().renderPdfPageRange("/in/a.pdf", path.join(dir, "page-1-1"), 1, options.pages ?? 1, 150, 2048,
      ext === "jpg" ? { format: "jpeg", quality: 85 } : { format: "png" }, check);
    const marker = path.join(dir, "decoded");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE: path.join(dir, "fixture"), EXT: ext, STDERR: options.stderr ?? "", MARKER: marker };
    await run("bash", plan.args, { env });
    return { decoded: await access(marker).then(() => true, () => false), file: await readFile(path.join(dir, `page-1-1-1.${ext}`)) };
  }
  const pixelsOf = (width: number, height: number) => [width * height];

  it.each(["jpg", "png"] as const)("accepts a real %s page without a decode when the screen passes", async (ext) => {
    const image = await renderedPageImage(ext, 1583, 2048);
    expect((await renderWith(image, ext, { pixels: pixelsOf(1583, 2048) })).decoded).toBe(false);
  });

  it("decodes a two-page render in full only when one of its pages is suspect", async () => {
    const image = await renderedPageImage("jpg", 1583, 2048);
    expect((await renderWith(image, "jpg", { pixels: [1583 * 2048, 1583 * 2048] }, { pages: 2 })).decoded).toBe(false);
    expect((await renderWith(image, "jpg", { pixels: [1583 * 2048, 1583 * 2048 * 50] }, { pages: 2 })).decoded).toBe(true);
  });

  it("decodes in full when asked (a smaller render retried for the byte budget, or the env flag)", async () => {
    const image = await renderedPageImage("jpg", 1583, 2048);
    expect((await renderWith(image, "jpg", { full: true, pixels: pixelsOf(1583, 2048) })).decoded).toBe(true);
    expect(pageRenderFullCheckForced({})).toBe(false);
    expect(pageRenderFullCheckForced({ DOCSLURP_PAGE_RENDER_FULL_CHECK: "1" })).toBe(true);
    expect(pageRenderFullCheckForced({ DOCSLURP_PAGE_RENDER_FULL_CHECK: "off" })).toBe(false);
  });

  it("decodes in full when the planned pixel counts are missing or do not match the pages written", async () => {
    const image = await renderedPageImage("png", 1583, 2048);
    expect((await renderWith(image, "png", {})).decoded).toBe(true);
    expect((await renderWith(image, "png", { pixels: [1583 * 2048] }, { pages: 2 })).decoded).toBe(true);
  });

  it("decodes in full when pdftoppm reports anything but a syntax warning", async () => {
    const image = await renderedPageImage("jpg", 1583, 2048);
    const pixels = pixelsOf(1583, 2048);
    expect((await renderWith(image, "jpg", { pixels }, { stderr: "Syntax Warning: Invalid Font Weight" })).decoded).toBe(false);
    expect((await renderWith(image, "jpg", { pixels }, { stderr: "Syntax Error (1234): Bad block header" })).decoded).toBe(true);
    expect((await renderWith(image, "jpg", { pixels }, { stderr: "Syntax Warning: x\nInternal Error: y" })).decoded).toBe(true);
  });

  it.each(["jpg", "png"] as const)("decodes a %s far over the ceiling for its pixel count (data that is not this page)", async (ext) => {
    const image = await renderedPageImage(ext, 600, 800, 2_000_000);
    expect((await renderWith(image, ext, { pixels: pixelsOf(600, 800) })).decoded).toBe(true);
  });

  // Every broken fixture is refused: by the full decode the screen starts, or by the host's structural screen.
  it.each([
    ["jpg", "header only (no scan data)", (b: Buffer) => headerOnlyImage("jpg", b), { decoded: true, host: false }],
    ["jpg", "scan ended early with EOI put back", (b: Buffer) => earlyEndedImage("jpg", b, 0.1), { decoded: true, host: true }],
    ["jpg", "cut short (no EOI)", (b: Buffer) => b.subarray(0, b.length >> 1), { host: false }],
    ["png", "header only (no IDAT)", (b: Buffer) => headerOnlyImage("png", b), { decoded: true, host: false }],
    ["png", "zlib stream ended early with IEND put back", (b: Buffer) => earlyEndedImage("png", b, 0.05), { decoded: true, host: true }],
    ["png", "cut short (no IEND)", (b: Buffer) => b.subarray(0, b.length >> 1), { host: false }],
  ] as const)("catches a %s %s", async (ext, _name, corrupt, expected: { decoded?: boolean; host: boolean }) => {
    const broken = corrupt(await renderedPageImage(ext, 1583, 2048));
    const { decoded } = await renderWith(broken, ext, { pixels: pixelsOf(1583, 2048) });
    const host = (ext === "jpg" ? jpegStructureComplete : pngStructureComplete)(broken);
    // A file cut short is the host's to refuse (no end marker); the VM may or may not decode it, depending on what was left.
    expect({ decoded: expected.decoded ?? decoded, host }).toEqual({ decoded, host: expected.host });
    expect(decoded || !host).toBe(true);
    // Whichever catches it, the page is never accepted: the screen's full decode refuses it in the VM.
    if (tools && decoded) {
      const dir = await scratch();
      await writeFile(path.join(dir, `page-1-1-1.${ext}`), broken);
      expect((await runCheck(path.join(dir, "page-1-1"), ext, 2048)).code).toBe(1);
    }
  });
});
