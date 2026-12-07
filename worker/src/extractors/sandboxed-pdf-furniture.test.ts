import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSandboxedPdfResult, type SandboxedPdfJob } from "./plugins.js";
import { furnitureForResend, sandboxedPdfFurniture } from "./sandboxed-pdf-furniture.js";
import { firstPassBatchOptions } from "../pipeline/first-pass.js";

const stream = (...lines: object[]) => [{ type: "header", schema: "doppler-furniture/1" }, ...lines].map((line) => JSON.stringify(line)).join("\n") + "\n";
const header = (page: number) => ({ type: "line", page, edge: "top", text: "Example Corp - Form DS-4417 Rev. 03/2026" });
const base = { exitCode: 0, stdout: "", stderr: "" };

describe("sandboxed PDF furniture", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes the provider's removed lines off the result and keeps the validated lines for the job", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    const result = acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1), header(2), { type: "end", lines: 2, truncated: false }) }, 2);
    expect(result).not.toHaveProperty("furniture", expect.anything());
    expect(sandboxedPdfFurniture(job)?.lines.map((line) => line.page)).toEqual([1, 2]);
  });

  it("bounds the lines by the host's page count and never refuses the run over them", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1), header(9)) }, 2);
    expect(sandboxedPdfFurniture(job)?.lines.map((line) => line.page)).toEqual([1]);
    for (const furniture of ["garbage", { lines: [] }, Buffer.from([0xff]), "x".repeat(10_000_000)]) {
      expect(() => acceptSandboxedPdfResult(job, { ...base, furniture }, 2)).not.toThrow();
      expect(sandboxedPdfFurniture(job)).toBeUndefined();
    }
  });

  it("forgets an earlier result's lines and drops them unread when furniture is off", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1)) }, 1);
    acceptSandboxedPdfResult(job, base, 1);
    expect(sandboxedPdfFurniture(job)).toBeUndefined();
    vi.stubEnv("DOCSLURP_DOPPLER_FURNITURE", "off");
    acceptSandboxedPdfResult(job, { ...base, furniture: stream(header(1)) }, 1);
    expect(sandboxedPdfFurniture(job)).toBeUndefined();
  });

  it("re-sends the validated lines, not the guest's bytes, for a stored batch result", () => {
    const job: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(job, { ...base, furniture: stream({ ...header(1), text: "  Form\u0007 DS-4417  " }, { type: "end", lines: 1, truncated: false }) }, 1);
    const resent = furnitureForResend(job)!;
    expect(resent).toContain('"text":"Form DS-4417"');
    const served: SandboxedPdfJob = { input: "/a", output: "/b", furniture: true };
    acceptSandboxedPdfResult(served, { ...base, furniture: resent }, 1);
    expect(sandboxedPdfFurniture(served)).toEqual(sandboxedPdfFurniture(job));
  });

  it("asks the first pass for removed lines unless DOCSLURP_DOPPLER_FURNITURE is off", () => {
    expect(firstPassBatchOptions({} as never, {}).furniture).toBe(true);
    expect(firstPassBatchOptions({} as never, { DOCSLURP_DOPPLER_FURNITURE: "off" }).furniture).toBeUndefined();
  });
});
