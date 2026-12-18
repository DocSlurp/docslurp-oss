import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readPageRouterMode } from "../../config.js";
import { EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest, type SandboxedOcrProvider } from "../../extractors/plugins.js";
import { CommandRunner } from "../../tools/runner.js";
import { ocrMaxLongEdge, readWithOcr } from "../engine.js";
import { ocrEscalationEnabled } from "../hosted-reader.js";
import { assertOcrConfiguration, classifyOcrRunError, localOcrRefusal, OcrDeterministicFailure, OcrInfrastructureError, ocrLongEdgeOptIn, OcrRefusedError, resolveOcrMode, resolveServiceProfile } from "../mode.js";
import { assertOcrPageReaderConfiguration, assertVisionPageReaderConfiguration, ocrPageReaderMode, visionPageReaderMode } from "../page-reader-mode.js";

function provider(overrides: Partial<SandboxedOcrProvider> = {}): SandboxedOcrProvider {
  return {
    id: "test-vm-ocr",
    maxSourceBytes: 1024 * 1024,
    assertConfigured: vi.fn(),
    run: vi.fn(async () => { throw new Error("the VM must not run in this test"); }),
    timeoutMs: () => 60_000,
    ...overrides,
  };
}

function register(ocr: SandboxedOcrProvider): void {
  registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-ocr-plugin", sandboxedOcr: ocr });
}

beforeEach(() => {
  resetExtractorPluginsForTest();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  resetExtractorPluginsForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("resolveOcrMode", () => {
  it("defaults to vm under the service profile and off elsewhere, production included", () => {
    expect(resolveOcrMode({ NODE_ENV: "production", DOCSLURP_SERVICE_PROFILE: "service" })).toBe("vm");
    // A stock self-hosted install (NODE_ENV=production, no plugin) must start: it reads no OCR.
    expect(resolveOcrMode({ NODE_ENV: "production" })).toBe("off");
    expect(resolveOcrMode({ NODE_ENV: "production", DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toBe("off");
    expect(resolveOcrMode({ NODE_ENV: "development" })).toBe("off");
    expect(resolveOcrMode({ NODE_ENV: "test" })).toBe("off");
    expect(resolveOcrMode({})).toBe("off");
    expect(resolveOcrMode({ NODE_ENV: "production", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_MODE: "  " })).toBe("vm");
  });

  it("accepts each mode, case-insensitively", () => {
    for (const mode of ["vm", "local", "hosted", "off"] as const) {
      expect(resolveOcrMode({ DOCSLURP_OCR_MODE: mode })).toBe(mode);
      expect(resolveOcrMode({ DOCSLURP_OCR_MODE: ` ${mode.toUpperCase()} ` })).toBe(mode);
    }
  });

  it("throws on an unknown value instead of picking a default", () => {
    for (const value of ["tesseract", "on", "true", "vm,local", "sandbox"]) {
      expect(() => resolveOcrMode({ DOCSLURP_OCR_MODE: value, NODE_ENV: "production" }), value).toThrow(/DOCSLURP_OCR_MODE must be one of/);
    }
  });

  it("validates DOCSLURP_SERVICE_PROFILE", () => {
    expect(resolveServiceProfile({})).toBeNull();
    expect(resolveServiceProfile({ DOCSLURP_SERVICE_PROFILE: "Self-Hosted" })).toBe("self-hosted");
    expect(resolveServiceProfile({ DOCSLURP_SERVICE_PROFILE: "service" })).toBe("service");
    expect(() => resolveServiceProfile({ DOCSLURP_SERVICE_PROFILE: "selfhosted" })).toThrow(/DOCSLURP_SERVICE_PROFILE/);
  });
});

describe("assertOcrConfiguration", () => {
  it("validates scan orientation at startup and requires VM OCR when enabled", () => {
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "off", DOCSLURP_OCR_NORMALIZE_ORIENTATION: "true" })).toThrow(/must be on or off/);
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "off", DOCSLURP_OCR_NORMALIZE_ORIENTATION: "on" })).toThrow(/requires.*VM|requires.*vm/);
    const ocr = provider();
    register(ocr);
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_NORMALIZE_ORIENTATION: "on" })).not.toThrow();
    expect(ocr.assertConfigured).toHaveBeenCalledOnce();
    expect(assertOcrConfiguration({
      DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_NORMALIZE_ORIENTATION: "on", DOCSLURP_DISABLE: "ocr",
    })).toBe("off");
    expect(ocr.assertConfigured).toHaveBeenCalledOnce();
  });

  it("keeps the 2000 px long edge by default and warns at startup when an operator opts in above it", () => {
    expect(ocrMaxLongEdge({})).toBe(2000);
    expect(ocrLongEdgeOptIn({})).toBeNull();
    expect(ocrLongEdgeOptIn({ DOCSLURP_OCR_MAX_LONG_EDGE: "2000" })).toBeNull();
    expect(ocrLongEdgeOptIn({ DOCSLURP_OCR_MAX_LONG_EDGE: "9000" })).toBeNull();
    expect(ocrLongEdgeOptIn({ DOCSLURP_OCR_MAX_LONG_EDGE: "4000" })).toBe(4000);
    register(provider());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service" });
    expect(warn).not.toHaveBeenCalled();
    assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_MAX_LONG_EDGE: "4000" });
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/long-edge-opt-in DOCSLURP_OCR_MAX_LONG_EDGE=4000 .*cost more than the Rich page/);
  });

  it("refuses to start in vm mode without a provider", () => {
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm" })).toThrow(/needs an OCR provider plugin.*refusing to start/);
  });

  it("calls the provider's assertConfigured when one is registered, and propagates its refusal", () => {
    const ready = provider();
    register(ready);
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service" })).toBe("vm");
    expect(ready.assertConfigured).toHaveBeenCalledTimes(1);
    resetExtractorPluginsForTest();
    register(provider({ assertConfigured: () => { throw new Error("VM image is not pinned"); } }));
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service" })).toThrow("VM image is not pinned");
  });

  it("refuses to start when a VM OCR provider is loaded but DOCSLURP_SERVICE_PROFILE is unset", () => {
    register(provider());
    for (const mode of ["vm", "off", "hosted"]) {
      expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: mode }), mode).toThrow(/DOCSLURP_PROFILE is unset or dev.*refusing to start/);
    }
    expect(() => assertOcrConfiguration({})).toThrow(/DOCSLURP_PROFILE is unset/);
  });

  it("refuses local mode whenever a VM OCR provider is loaded, even under the self-hosted profile", () => {
    register(provider());
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local", DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toThrow(/VM provider is loaded.*refusing to start/);
    expect(localOcrRefusal({ DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toMatch(/VM OCR provider is loaded/);
  });

  it("reads DOCSLURP_PROFILE beside the old name, refuses a conflict, and lets DOCSLURP_DISABLE only lower the mode", () => {
    expect(resolveOcrMode({ DOCSLURP_PROFILE: "service" })).toBe("vm");
    expect(resolveOcrMode({ DOCSLURP_PROFILE: "selfhost" })).toBe("off");
    expect(resolveOcrMode({ DOCSLURP_PROFILE: "service", DOCSLURP_DISABLE: "ocr" })).toBe("off");
    expect(resolveOcrMode({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_DISABLE: "ocr" })).toBe("off");
    expect(resolveOcrMode({ DOCSLURP_OCR_MODE: "hosted", DOCSLURP_DISABLE: "ai" })).toBe("off");
    expect(resolveOcrMode({ DOCSLURP_OCR_MODE: "local", DOCSLURP_DISABLE: "ocr,typo" })).toBe("off");
    expect(resolveOcrMode({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_DISABLE: "ai" })).toBe("vm");
    expect(resolveServiceProfile({ DOCSLURP_PROFILE: "selfhost" })).toBe("self-hosted");
    expect(resolveServiceProfile({ DOCSLURP_PROFILE: "dev" })).toBeNull();
    expect(() => resolveServiceProfile({ DOCSLURP_PROFILE: "service", DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toThrow(/conflicts/);
    expect(() => resolveServiceProfile({ DOCSLURP_PROFILE: "selfhost", DOCSLURP_SERVICE_PROFILE: "service" })).toThrow(/conflicts/);
    expect(() => resolveServiceProfile({ DOCSLURP_PROFILE: "dev", DOCSLURP_SERVICE_PROFILE: "service" })).toThrow(/conflicts/);
    expect(() => resolveServiceProfile({ DOCSLURP_PROFILE: "hosted" })).toThrow(/must be one of/);
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local", DOCSLURP_PROFILE: "service" })).toThrow(/VM boundary.*refusing to start/);
    expect(localOcrRefusal({ DOCSLURP_PROFILE: "selfhost" })).toBeNull();
  });

  it("refuses local mode under the service profile and with the profile unset", () => {
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local", DOCSLURP_SERVICE_PROFILE: "service" })).toThrow(/VM boundary.*refusing to start/);
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local" })).toThrow(/needs DOCSLURP_PROFILE=selfhost \(or DOCSLURP_SERVICE_PROFILE=self-hosted\); refusing to start/);
    expect(localOcrRefusal({ DOCSLURP_SERVICE_PROFILE: "service" })).toMatch(/service/);
  });

  it("allows local mode under the self-hosted profile", () => {
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local", DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toBe("local");
    expect(localOcrRefusal({ DOCSLURP_SERVICE_PROFILE: "self-hosted" })).toBeNull();
  });

  it("passes off and hosted without a provider, and rejects an unknown profile in any mode", () => {
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "off" })).toBe("off");
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "hosted" })).toBe("hosted");
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "off", DOCSLURP_SERVICE_PROFILE: "whatever" })).toThrow(/DOCSLURP_SERVICE_PROFILE/);
  });
});

describe("production refusal reaches no local OCR command", () => {
  let scratch: string;
  let source: string;
  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "docslurp-ocr-mode-"));
    source = path.join(scratch, "scan.png");
    await writeFile(source, "not decoded");
  });
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  function spiedRunner() {
    const runner = new CommandRunner();
    const spies = {
      plan: vi.spyOn(runner, "plan"),
      launch: vi.spyOn(runner, "launch"),
      run: vi.spyOn(runner, "run"),
      localOcrRead: vi.spyOn(runner, "localOcrRead"),
      sandboxedOcrRead: vi.spyOn(runner, "sandboxedOcrRead"),
    };
    return { runner, spies };
  }

  it("the service profile with no mode and no provider: startup throws, and a read is refused without planning or spawning", async () => {
    const env = { NODE_ENV: "production", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_SCRATCH_DIR: scratch } as NodeJS.ProcessEnv;
    expect(() => assertOcrConfiguration(env)).toThrow(/refusing to start/);
    const { runner, spies } = spiedRunner();
    await expect(readWithOcr(runner, { source, kind: "image", escalation: false, env })).rejects.toThrow(/sandboxed OCR provider/);
    expect(spies.sandboxedOcrRead).toHaveBeenCalledTimes(1);
    expect(spies.localOcrRead).not.toHaveBeenCalled();
    expect(spies.plan).not.toHaveBeenCalled();
    expect(spies.launch).not.toHaveBeenCalled();
    expect(spies.run).not.toHaveBeenCalled();
  });

  it("local mode under DOCSLURP_SERVICE_PROFILE=service: localOcrRead refuses without planning a command", async () => {
    const env = { DOCSLURP_OCR_MODE: "local", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_SCRATCH_DIR: scratch } as NodeJS.ProcessEnv;
    const { runner, spies } = spiedRunner();
    const read = readWithOcr(runner, { source, kind: "image", escalation: false, env });
    await expect(read).rejects.toBeInstanceOf(OcrRefusedError);
    await expect(read).rejects.toMatchObject({ reason: "profile" });
    expect(spies.localOcrRead).toHaveBeenCalledTimes(1);
    expect(spies.sandboxedOcrRead).not.toHaveBeenCalled();
    expect(spies.plan).not.toHaveBeenCalled();
    expect(spies.launch).not.toHaveBeenCalled();
    expect(spies.run).not.toHaveBeenCalled();
  });

  it("local mode with the profile unset is refused the same way", async () => {
    const { runner, spies } = spiedRunner();
    const job = { input: source, kind: "image" as const, output: path.join(scratch, "r.json"), imageDir: path.join(scratch, "img"), recognisers: ["multi"], maxAttempts: 1, retryBelow: 0.8, maxFrames: 1, maxLongEdge: 2000, escalation: null };
    await expect(runner.localOcrRead(job, { DOCSLURP_OCR_MODE: "local" })).rejects.toMatchObject({ name: "OcrRefusedError", reason: "profile" });
    // A runner asked for local OCR while the mode is vm refuses too: the mode, not the caller, decides.
    await expect(runner.localOcrRead(job, { DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "self-hosted" })).rejects.toMatchObject({ reason: "mode" });
    expect(spies.plan).not.toHaveBeenCalled();
  });

  it("off and hosted refuse before touching the runner", async () => {
    for (const mode of ["off", "hosted"]) {
      const { runner, spies } = spiedRunner();
      await expect(readWithOcr(runner, { source, kind: "image", escalation: false, env: { DOCSLURP_OCR_MODE: mode } })).rejects.toBeInstanceOf(OcrRefusedError);
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    }
  });

  it("the launch dispatch of a VM plan without a provider refuses rather than spawning", async () => {
    const { runner } = spiedRunner();
    const job = { input: source, kind: "image" as const, output: path.join(scratch, "r.json"), imageDir: path.join(scratch, "img"), recognisers: ["multi"], maxAttempts: 1, retryBelow: 0.8, maxFrames: 1, maxLongEdge: 2000, escalation: null };
    await expect(runner.run({ binary: "forged", args: [], available: true, sandboxedOcr: job })).rejects.toThrow(/sandboxed OCR provider/);
  });
});

describe("classifyOcrRunError", () => {
  const exit = (code: number | null) => Object.assign(new Error(`python3 (${code}): refused`), { name: "CommandExitError", exitCode: code });

  it("treats a provider's ocrRefused error and the CLI's refusal exit codes as deterministic", () => {
    expect(classifyOcrRunError(Object.assign(new Error("input refused"), { ocrRefused: true }))).toBeInstanceOf(OcrDeterministicFailure);
    for (const code of [2, 3, 4, 5]) expect(classifyOcrRunError(exit(code)), String(code)).toBeInstanceOf(OcrDeterministicFailure);
  });

  it("treats VM creation, capacity, deadlines and unknown exits as infrastructure", () => {
    for (const error of [new Error("vm create failed"), Object.assign(new Error("deadline"), { name: "SandboxRunError" }), exit(null), exit(137), exit(1), "boom"]) {
      expect(classifyOcrRunError(error)).toBeInstanceOf(OcrInfrastructureError);
    }
    // A provider must opt in to a deterministic refusal; anything else retries.
    expect(classifyOcrRunError(Object.assign(new Error("x"), { ocrRefused: "yes" }))).toBeInstanceOf(OcrInfrastructureError);
  });

  it("passes aborts, teardown failures and already-classified errors through unchanged", () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const teardown = Object.assign(new Error("teardown"), { name: "CommandTeardownError" });
    const refused = new OcrRefusedError("off", "off");
    for (const error of [abort, teardown, refused]) expect(classifyOcrRunError(error)).toBe(error);
    const controller = new AbortController();
    controller.abort();
    const any = new Error("vm create failed");
    expect(classifyOcrRunError(any, controller.signal)).toBe(any);
  });
});

// #502: DOCSLURP_DISABLE switches only lower, and a switch never turns into a startup refusal (an emergency kill switch
// must not take the worker down): with the reader switched off its readiness checks are not needed.
describe("DOCSLURP_DISABLE in the OCR readers", () => {
  it("page-reader, ai and ocr turn the OCR page reader off; page-reader and ai turn the vision reader off", () => {
    for (const mode of ["all", "escalation"]) {
      expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: mode })).toBe(mode);
      for (const token of ["page-reader", "ai", "ocr", "AI , ocr"]) {
        expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: mode, DOCSLURP_DISABLE: token }), token).toBe("off");
      }
    }
    expect(visionPageReaderMode({ DOCSLURP_VISION_PAGE_READER: "all" })).toBe("all");
    expect(visionPageReaderMode({ DOCSLURP_VISION_PAGE_READER: "all", DOCSLURP_DISABLE: "page-reader" })).toBe("off");
    expect(visionPageReaderMode({ DOCSLURP_VISION_PAGE_READER: "all", DOCSLURP_DISABLE: "ai" })).toBe("off");
    // Unrelated switches leave it alone; an unknown value is still refused.
    expect(visionPageReaderMode({ DOCSLURP_VISION_PAGE_READER: "all", DOCSLURP_DISABLE: "charts" })).toBe("all");
    expect(() => ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "maybe", DOCSLURP_DISABLE: "page-reader" })).toThrow(/must be one of/);
  });

  it("the switches stand the readers down without a startup refusal (no provider needed)", () => {
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_DISABLE: "page-reader" }, "vm")).not.toThrow();
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "all" }, "vm")).toThrow(/needs a page image reader plugin/);
    expect(() => assertVisionPageReaderConfiguration({ DOCSLURP_VISION_PAGE_READER: "all", DOCSLURP_DISABLE: "ai" })).not.toThrow();
    // ocr off with the reader configured: the mode check passes (no OCR pages to read) instead of refusing.
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "local", DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_DISABLE: "ocr" })).toBe("off");
  });

  it("ai-escalation and ai turn escalation off; nothing turns it on", () => {
    expect(ocrEscalationEnabled({ DOCSLURP_OCR_ESCALATION: "on" })).toBe(true);
    expect(ocrEscalationEnabled({ DOCSLURP_OCR_ESCALATION: "on", DOCSLURP_DISABLE: "ai-escalation" })).toBe(false);
    expect(ocrEscalationEnabled({ DOCSLURP_OCR_ESCALATION: "on", DOCSLURP_DISABLE: "ai" })).toBe(false);
    expect(ocrEscalationEnabled({ DOCSLURP_OCR_ESCALATION: "on", DOCSLURP_DISABLE: "unknown-token" })).toBe(false);
    for (const disable of ["", "ocr", "router", "charts"]) {
      expect(ocrEscalationEnabled({ DOCSLURP_DISABLE: disable })).toBe(false);
    }
  });

  it("leaves the page router reader itself unchanged (config.ts and run creation apply the router switch)", () => {
    expect(readPageRouterMode("active")).toBe("active");
    // config.ts reads the switch from process.env; the reader itself is unchanged.
    expect(readPageRouterMode("off")).toBe("off");
  });
});
