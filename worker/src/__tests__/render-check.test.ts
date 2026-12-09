import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { jpegStructureComplete, pngStructureComplete } from "../pipeline/pdf-asset-cache.js";
import { headerOnlyImage, renderedPageImage, truncatedImage } from "../test/rendered-images.js";
import { CommandRunner } from "../tools/runner.js";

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
