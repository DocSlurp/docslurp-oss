import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  activeCapabilityPools, AutomaticCallRefusedError, defaultPipelineFeatures, defaultVisionConfig, installTestPricing, resetActiveCapabilityPoolsForTests,
  resetPricingProviderForTests, setActiveOpenAiResidency, visionConfigSchema,
} from "@docslurp/shared";

import type { Config } from "../config.js";
import { initializeCapabilityPools } from "../lib/capability-pools.js";
import { guardedVisionCall } from "../lib/guarded-vision-call.js";
import { resetOpenAiResidencyProbeForTests, verifyOpenAiResidency } from "../lib/openai-residency-probe.js";
import { isTablePage, isTableReaderPage, readTablePageReaderPages, TABLE_PAGE_READER_PAGES_ENV, readTablePageReader, readUnknownGridTablePages, UNKNOWN_GRID_TABLE_PAGES_ENV, recordTablePageReadOutcome, resetTablePageReaderPauseForTests, TABLE_READ_PAUSE_AFTER_FAILURES, TABLE_READ_PAUSE_MS, tablePageReaderPaused, TABLE_PAGE_READ_REASONING, tablePageRead, tablePageReaderMember } from "../lib/table-page-reader.js";
import { decideVisionAdmission, MemoryVisionAttemptBackend, resolveVisionGuardConfig } from "../lib/vision-attempt-guard.js";
import { ENCODING_TABLE_READ_SIGNAL, RULED_GRID_SIGNAL, TABLE_UNRELIABLE_SIGNAL, UNKNOWN_GRID_TABLE_SIGNAL } from "../stages/classify-route.js";
import { legacyPageHints, pageTaskHints, tableReaderOf, VisionExtractStage } from "../stages/vision-extract.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { CommandRunner } from "../tools/runner.js";
import { visionTemperature } from "../tools/vision-model-profiles.js";
import { executeVisionRuntime, visionPromptTemplates, VisionRouteRegionError } from "../tools/vision-runtime.js";
import { resetStreamingSupportForTest } from "../tools/vision-stream.js";
import { inAllowingRun } from "../test/provider-scope.js";

const GLM = "llm://openrouter/z-ai/glm-5.3-flash";
const LUNA = "llm://openrouter/openai/gpt-6-luna";
const DIRECT = "llm://openai/gpt-6-luna";
const US_BASE = "https://us.api.openai.com/v1";
const ATTESTED = { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: US_BASE, OPENAI_API_KEY: "oa-key" };
const PROBE_MESSAGE_US = "Attempted to access resource with incorrect regional hostname. Please make your request to us.api.openai.com";
const usProjectAnswer = (async () => new Response(JSON.stringify({ error: { message: PROBE_MESSAGE_US, type: "invalid_request_error", code: "incorrect_hostname" } }), { status: 401 })) as unknown as typeof fetch;
const quiet = () => undefined;

async function attest() {
  resetOpenAiResidencyProbeForTests();
  await verifyOpenAiResidency(ATTESTED, { fetchImpl: usProjectAnswer });
  return initializeCapabilityPools(ATTESTED, quiet);
}

beforeEach(() => {
  resetTablePageReaderPauseForTests();
  resetOpenAiResidencyProbeForTests();
  resetActiveCapabilityPoolsForTests();
  setActiveOpenAiResidency(null);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  resetActiveCapabilityPoolsForTests();
  resetOpenAiResidencyProbeForTests();
  setActiveOpenAiResidency(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPricingProviderForTests();
});

describe("which pages are table pages", () => {
  it("takes table evidence from routing, never unknown grids alone", () => {
    expect(isTablePage({ route: "table-heavy", signals: ["table-markers"] })).toBe(true);
    expect(isTablePage({ route: "table-heavy", signals: ["grids-unknown"] })).toBe(false);
    expect(isTablePage({ route: "straightforward-text", signals: ["dense-prose"] })).toBe(false);
    expect(isTablePage({ route: "form", ocrDecision: { signals: [TABLE_UNRELIABLE_SIGNAL] } })).toBe(true);
    expect(isTablePage({ route: "straightforward-text", ocrDecision: { signals: [ENCODING_TABLE_READ_SIGNAL] } })).toBe(true);
    expect(isTablePage({ route: "straightforward-text", mixedRasterRegion: { kind: "table" } })).toBe(true);
    expect(isTablePage({ route: "straightforward-text", mixedRasterRegion: {} })).toBe(false);
  });

  it("takes unknown grids with the page's own table evidence, any route, unless the setting is off", () => {
    const unknownTable = { route: "table-heavy", signals: ["grids-unknown", UNKNOWN_GRID_TABLE_SIGNAL] };
    const formTable = { route: "form", signals: ["field-markers", UNKNOWN_GRID_TABLE_SIGNAL] };
    expect(isTablePage(unknownTable, {})).toBe(true);
    expect(isTablePage(formTable, {})).toBe(true);
    for (const off of ["off", "0", "false", " OFF "]) {
      expect(isTablePage(unknownTable, { [UNKNOWN_GRID_TABLE_PAGES_ENV]: off })).toBe(false);
      expect(isTablePage(formTable, { [UNKNOWN_GRID_TABLE_PAGES_ENV]: off })).toBe(false);
    }
    expect(readUnknownGridTablePages({})).toBe(true);
    expect(readUnknownGridTablePages({ [UNKNOWN_GRID_TABLE_PAGES_ENV]: "on" })).toBe(true);
    expect(readUnknownGridTablePages({ [UNKNOWN_GRID_TABLE_PAGES_ENV]: "maybe" })).toBe(true);
  });

  it("carries table pages through triage hints and fanned-out page tasks", () => {
    const hints = legacyPageHints([
      { pageNumber: 1, textDensityScore: 0.4, signals: ["table-markers"], route: "table-heavy" },
      { pageNumber: 2, textDensityScore: 0.4, signals: ["dense-prose"], route: "straightforward-text" },
    ]);
    expect([...hints.tablePages!]).toEqual([1]);
    expect([...pageTaskHints({ pageNumber: 3, tablePage: true }).tablePages!]).toEqual([3]);
    expect([...pageTaskHints({ pageNumber: 3 }).tablePages!]).toEqual([]);
    expect([...pageTaskHints({ pageNumber: 3, mathPage: true }).mathPages!]).toEqual([3]);
    expect(pageTaskHints({ pageNumber: 3 }).mathPages).toBeUndefined();
  });
});

describe("which table pages the table page reader reads", () => {
  const ruled = { route: "table-heavy", signals: ["table-markers", RULED_GRID_SIGNAL] };
  const whitespace = { route: "table-heavy", signals: ["table-markers", "numeric-heavy"] };
  const unknownTable = { route: "table-heavy", signals: ["grids-unknown", UNKNOWN_GRID_TABLE_SIGNAL] };

  it("by default only table pages with a ruled grid; every table page with `all`", () => {
    expect(isTableReaderPage(ruled, {})).toBe(true);
    expect(isTableReaderPage(whitespace, {})).toBe(false);
    expect(isTableReaderPage(unknownTable, {})).toBe(false);
    expect(isTableReaderPage({ route: "straightforward-text", signals: [RULED_GRID_SIGNAL] }, {})).toBe(false);
    const all = { [TABLE_PAGE_READER_PAGES_ENV]: "all" };
    expect([ruled, whitespace, unknownTable].map((page) => isTableReaderPage(page, all))).toEqual([true, true, true]);
    expect(readTablePageReaderPages({})).toBe("ruled");
    expect(readTablePageReaderPages({ [TABLE_PAGE_READER_PAGES_ENV]: " ALL " })).toBe("all");
    expect(readTablePageReaderPages({ [TABLE_PAGE_READER_PAGES_ENV]: "maybe" })).toBe("ruled");
  });

  it("travels with page hints and fanned-out tasks; a task from before the setting keeps the reader", () => {
    const hints = legacyPageHints([
      { pageNumber: 1, textDensityScore: 0.4, ...ruled },
      { pageNumber: 2, textDensityScore: 0.4, ...whitespace },
    ]);
    expect([...hints.tablePages!]).toEqual([1, 2]);
    expect([1, 2, 3].map((page) => tableReaderOf(hints, page))).toEqual([true, false, false]);
    // The whitespace table page is still a table page: never an escalation candidate.
    expect(hints.cascadePages?.size).toBe(0);
    expect(tableReaderOf(pageTaskHints({ pageNumber: 4, tablePage: true, tableReader: false }), 4)).toBe(false);
    expect(tableReaderOf(pageTaskHints({ pageNumber: 4, tablePage: true, tableReader: true }), 4)).toBe(true);
    expect(tableReaderOf(pageTaskHints({ pageNumber: 4, tablePage: true }), 4)).toBe(true);
    expect(tableReaderOf(pageTaskHints({ pageNumber: 4, tableReader: true }), 4)).toBe(false);
  });
});

describe("the table page reader setting and member", () => {
  it("is on by default; off, unknown and spelled-out values", () => {
    expect(readTablePageReader({})).toBe("luna-low");
    expect(readTablePageReader({ DOCSLURP_TABLE_PAGE_READER: "off" })).toBe("off");
    expect(readTablePageReader({ DOCSLURP_TABLE_PAGE_READER: "LUNA-LOW" })).toBe("luna-low");
    expect(readTablePageReader({ DOCSLURP_TABLE_PAGE_READER: "bogus" })).toBe("luna-low");
  });

  it("reads with GPT-6 Luna on OpenRouter's US hosts without residency, on OpenAI's regional API with it", async () => {
    expect(tablePageReaderMember()?.model).toBe(LUNA);
    await attest();
    expect(tablePageReaderMember(activeCapabilityPools())).toMatchObject({ model: DIRECT, id: "vision.llm.gpt-6-luna+openai.us" });
  });

  it("applies only to plain page transcription on a built-in hosted pool route", () => {
    const read = tablePageRead(defaultVisionConfig, null)!;
    expect(read.vision).toMatchObject({ modelUri: LUNA, prompt: "page-table-grid", remoteFallbackModelUri: null });
    expect(tablePageRead(defaultVisionConfig, null, { env: { DOCSLURP_TABLE_PAGE_READER: "off" } })).toBeNull();
    expect(tablePageRead(defaultVisionConfig, { type: "object", properties: { total: { type: "string" } } })).toBeNull();
    expect(tablePageRead({ ...defaultVisionConfig, prompt: "markdown-latex" }, null)).toBeNull();
    expect(tablePageRead({ ...defaultVisionConfig, remoteFallbackModelUri: LUNA }, null)).toBeNull();
    expect(tablePageRead(visionConfigSchema.parse({ modelUri: "llm://ollama/llava" }), null)).toBeNull();
    // A project reading on Luna itself gets the table read too.
    expect(tablePageRead(visionConfigSchema.parse({ modelUri: LUNA }), null)?.vision.modelUri).toBe(LUNA);
  });
});

describe("temperature above effort none", () => {
  it("omits temperature only for profiles that ask, and only above effort none", () => {
    const luna = "openai/gpt-6-luna";
    expect(visionTemperature(luna, "low")).toBeUndefined();
    expect(visionTemperature(luna, "minimal")).toBeUndefined();
    expect(visionTemperature(luna, "none")).toBe(0);
    expect(visionTemperature(luna, "low", 0.2)).toBe(0.2);
    expect(visionTemperature("gpt-6-luna", "low")).toBeUndefined();
    expect(visionTemperature("z-ai/glm-5.3-flash", "minimal")).toBe(0);
    expect(visionTemperature("google/gemini-3.1-flash-lite", undefined)).toBe(0);
  });
});

describe("the table read's place in the attempt guard and the pause", () => {
  it("gives the page's own read after a failed table read one more page bound, and nothing more", () => {
    const config = resolveVisionGuardConfig({});
    const snapshot = { scoped: true, pageAttempts: config.pageAttempts, runAttempts: 2, runFailures: 2, orgCents: 0, orgSettledCents: 0, routeOverruns: 0, routeCorrection: 1 } as never;
    const target = { documentId: "d", pageNumber: 1, purpose: "page" as const };
    expect(decideVisionAdmission(snapshot, target, config, 0.1)?.reason).toBe("page-attempt-limit");
    expect(decideVisionAdmission(snapshot, { ...target, afterTablePageRead: true }, config, 0.1)).toBeNull();
    const spent = { ...(snapshot as object), pageAttempts: 2 * config.pageAttempts } as never;
    expect(decideVisionAdmission(spent, { ...target, afterTablePageRead: true }, config, 0.1)?.reason).toBe("page-attempt-limit");
  });

  it("pauses after consecutive failures only; a success resets the count; the pause ends", () => {
    const now = 1_000_000;
    for (let i = 0; i < TABLE_READ_PAUSE_AFTER_FAILURES - 1; i += 1) recordTablePageReadOutcome(false, now);
    recordTablePageReadOutcome(true, now);
    recordTablePageReadOutcome(false, now);
    expect(tablePageReaderPaused(now)).toBe(false);
    for (let i = 0; i < TABLE_READ_PAUSE_AFTER_FAILURES; i += 1) recordTablePageReadOutcome(false, now);
    expect(tablePageReaderPaused(now)).toBe(true);
    expect(tablePageReaderPaused(now + TABLE_READ_PAUSE_MS)).toBe(false);
  });
});

describe("the table page request", () => {
  const cfg = { openRouterApiKey: "or-key", openAiApiKey: "oa-key", openAiBaseUrl: US_BASE, deepInfraApiKey: "di-key", visionStreaming: false } as Config;
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  let sent: Array<{ url: string; body: Record<string, any> }>;
  let answer: "serve" | 503;

  beforeEach(() => {
    sent = [];
    answer = "serve";
    vi.stubEnv("DOCSLURP_VISION_POOL_FALLBACK", "on");
    vi.stubEnv("VISION_STREAMING", "false");
    vi.stubEnv("AI_PROVIDER_MAX_INLINE_WAIT_MS", "1");
    vi.stubEnv("AI_PROVIDER_MAX_RETRIES", "0");
    resetStreamingSupportForTest();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    installTestPricing({ automaticCallValueUsd: () => 1 });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push({ url: String(url), body });
      if (answer === 503) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 });
      return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "<table><tr><td>1</td></tr></table>" }, finish_reason: "stop" }], usage: { prompt_tokens: 3_000, completion_tokens: 300 } }),
        { headers: { "content-type": "application/json" } });
    }));
  });

  async function read(vision: ReturnType<typeof visionConfigSchema.parse>, extra: Record<string, unknown>, pageClass: "fast" | "ocr" | "rich" | null = null) {
    const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "table-page-reader-"));
    const imagePath = join(dir, "page.png");
    await writeFile(imagePath, PNG);
    const host = { run: { id: "run-1", orgId: "org-a" }, visionAttempts: new MemoryVisionAttemptBackend(),
      ...(pageClass ? { usageLedger: { optionPageClass: () => pageClass } } : {}) };
    return guardedVisionCall({
      host, vision, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "page" }, record: () => null,
      call: (gate) => executeVisionRuntime({ imagePath, outputPath: `${imagePath}.json`, vision, cfg, runner: new CommandRunner(), privacyMode: "standard", gate, pageRead: true, visionModelFromProfile: true, ...extra }),
    }).catch((error: unknown) => error);
  }

  it("sends Luna effort low with page-table-grid, no temperature, on Luna's US hosts", async () => {
    const table = tablePageRead(defaultVisionConfig, null)!;
    const result = await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }));
    expect(result).toMatchObject({ result: { fallbackUsed: false } });
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body;
    expect(body.model).toBe("openai/gpt-6-luna");
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body).not.toHaveProperty("temperature");
    expect(body.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : []).find((part: any) => part.type === "text")?.text)
      .toBe(visionPromptTemplates["page-table-grid"]);
    expect([...body.provider.only].sort()).toEqual([...table.member.hosts].sort());
    expect(body.provider.max_price).toBeDefined();
  });

  it("leaves an ordinary page's read exactly as before: GLM, its own effort and temperature 0", async () => {
    await inAllowingRun(() => read(defaultVisionConfig, {}));
    expect(sent[0]!.body).toMatchObject({ model: "z-ai/glm-5.3-flash", reasoning: { effort: "minimal" }, temperature: 0 });
  });

  it("has no fallback ladder of its own: a failed table read throws for the caller's own read", async () => {
    answer = 503;
    const table = tablePageRead(defaultVisionConfig, null)!;
    const result = await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }));
    expect(result).toBeInstanceOf(Error);
    expect(new Set(sent.map((call) => call.body.model))).toEqual(new Set(["openai/gpt-6-luna"]));
  });

  // The direct lane (a table page) and the escalation lane (lib/table-escalation.ts) both read with tablePageRead's member
  // through this call, so one admission covers both. The page here is worth its read only when the read is planned
  // within OpenAI's documented 1,536-patch image maximum (plus the prompt): an uncapped Letter page plans far above it.
  it("is admitted on both Luna routes when planned at OpenAI's patch maximum, the direct and the escalation lane alike", async () => {
    const cappedInput = Math.ceil(1_536 * 2.46) + 600;
    installTestPricing({ automaticCallValueUsd: ({ inputTokens }) => (inputTokens <= cappedInput ? 1 : 1e-9) });
    const pooled = tablePageRead(defaultVisionConfig, null)!;
    expect(await inAllowingRun(() => read(pooled.vision, { tablePage: { member: pooled.member }, reasoning: TABLE_PAGE_READ_REASONING })))
      .toMatchObject({ result: { fallbackUsed: false } });
    await attest();
    const direct = tablePageRead(defaultVisionConfig, null)!;
    expect(direct.vision.modelUri).toBe(DIRECT);
    expect(await inAllowingRun(() => read(direct.vision, { tablePage: { member: direct.member }, reasoning: TABLE_PAGE_READ_REASONING })))
      .toMatchObject({ result: { fallbackUsed: false, poolMemberId: "vision.llm.gpt-6-luna+openai.us" } });
    expect(sent.map((call) => call.body.model)).toEqual(["openai/gpt-6-luna", "gpt-6-luna"]);
  });

  it("is refused before sending when the margin gate refuses it", async () => {
    installTestPricing({ automaticCallValueUsd: () => 1e-9 });
    const table = tablePageRead(defaultVisionConfig, null)!;
    const result = await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }));
    expect(result).toBeInstanceOf(AutomaticCallRefusedError);
    expect(sent).toHaveLength(0);
  });

  it("is valued at the run's option class, like the run's own page reads", async () => {
    const seen: Array<string | undefined> = [];
    installTestPricing({ automaticCallValueUsd: (call) => { seen.push((call as { pageClass?: string }).pageClass); return 1; } });
    const table = tablePageRead(defaultVisionConfig, null)!;
    await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }, "rich"));
    expect(seen[0]).toBe("rich");
    seen.length = 0;
    // An Auto run states its class too: the read is valued at the Auto page.
    await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }, "ocr"));
    expect(seen[0]).toBe("ocr");
    seen.length = 0;
    // A Text run states its class as well.
    await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }, "fast"));
    expect(seen[0]).toBe("fast");
  });

  it("under an attested residency, reads on OpenAI's regional API at reasoning_effort low with no temperature", async () => {
    await attest();
    const table = tablePageRead(defaultVisionConfig, null)!;
    expect(table.vision.modelUri).toBe(DIRECT);
    const result = await inAllowingRun(() => read(table.vision, { tablePage: { member: table.member }, reasoning: TABLE_PAGE_READ_REASONING }));
    expect(result).toMatchObject({ result: { fallbackUsed: false, poolMemberId: "vision.llm.gpt-6-luna+openai.us" } });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.startsWith(US_BASE)).toBe(true);
    expect(sent[0]!.body).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "low" });
    expect(sent[0]!.body).not.toHaveProperty("temperature");
    expect(sent[0]!.body).not.toHaveProperty("reasoning");
  });

  it("never reads on OpenAI's API as a configured model, and not without an attested residency", async () => {
    await attest();
    const direct = visionConfigSchema.parse({ modelUri: DIRECT });
    expect(await inAllowingRun(() => read(direct, {}))).toBeInstanceOf(VisionRouteRegionError);
    // A table read whose member is not the configured model is refused too.
    const member = tablePageReaderMember(activeCapabilityPools())!;
    expect(await inAllowingRun(() => read(visionConfigSchema.parse({ modelUri: GLM }), { tablePage: { member } }))).toBeInstanceOf(Error);
    resetActiveCapabilityPoolsForTests();
    setActiveOpenAiResidency(null);
    // Without the attestation the route itself is refused (no region, no price): nothing is sent.
    expect(await inAllowingRun(() => read(direct, { tablePage: { member } }))).toBeInstanceOf(Error);
    expect(sent).toHaveLength(0);
  });
});

describe("vision-extract reads table pages with the table page reader", () => {
  function harness(tableRead: "serve" | "fail" | "refuse" = "serve", tableSignals: string[] = ["table-markers", RULED_GRID_SIGNAL]) {
    const document = { id: "doc-1", filename: "t.pdf", mimeType: "application/pdf", sourceKey: "t.pdf", pageCount: 2 } as never;
    const state = WorkflowState.create({ id: "run-1", orgId: "org-1", userId: "user-1", spentCents: 0, pipeline: { ...defaultPipelineFeatures } } as never, [document]);
    const rasters = {
      renderSelectedPages: async ({ pageNumbers }: { pageNumbers: number[] }) =>
        pageNumbers.map((pageNumber) => ({ pageNumber, artifactKey: `p${pageNumber}`, artifactUri: `s3://b/p${pageNumber}`, mimeType: "image/png" })),
    };
    const storage = { downloadToTempFile: async () => join(await mkdtemp(join(process.env.TMPDIR || tmpdir(), "table-reader-")), "page.png") };
    const stage = new VisionExtractStage({} as never, storage as never, {} as never, rasters as never);
    const internals = stage as unknown as { callVisionOnImage: (...args: any[]) => Promise<any>; extractVisionPagesFromCache: (...args: any[]) => Promise<any[]> };
    const calls: Array<{ page: number; model: string; prompt: string; reader: Record<string, unknown> | undefined; limits: Record<string, unknown> | undefined }> = [];
    vi.spyOn(internals, "callVisionOnImage").mockImplementation(async (_state, _doc, vision, image, _signal, _sink, _purpose, limits, _accept, reader) => {
      calls.push({ page: image.pageNumber, model: vision.modelUri, prompt: vision.prompt, reader, limits });
      if (reader?.tablePage && tableRead !== "serve") throw tableRead === "refuse" ? new AutomaticCallRefusedError("table page reader", { allowed: false } as never) : new Error("upstream 503");
      return { pageNumber: image.pageNumber, inputTokens: 1, outputTokens: 1, latencyMs: 1, text: `page ${image.pageNumber} by ${vision.modelUri}` };
    });
    const hints = legacyPageHints([
      { pageNumber: 1, textDensityScore: 0.4, signals: tableSignals, route: "table-heavy" },
      { pageNumber: 2, textDensityScore: 0.4, signals: ["dense-prose"], route: "straightforward-text" },
    ]);
    const read = () => internals.extractVisionPagesFromCache(state, document, state.run.pipeline.vision, [1, 2], undefined, undefined, undefined, false, { hints, skips: new Map() });
    return { read, calls };
  }

  it("reads a table page without a ruled grid with the run's own read", async () => {
    const h = harness("serve", ["table-markers", "numeric-heavy"]);
    await h.read();
    expect(h.calls.map((call) => [call.page, call.model, call.reader?.tablePage ? "table" : "own"]).sort()).toEqual([
      [1, defaultVisionConfig.modelUri, "own"], [2, defaultVisionConfig.modelUri, "own"]]);
  });

  it("reads the table page with Luna low + grid and the other page with the run's own read", async () => {
    const h = harness();
    const outputs = await h.read();
    expect(h.calls.map(({ page, model, prompt }) => [page, model, prompt]).sort()).toEqual([[1, LUNA, "page-table-grid"], [2, GLM, "<OCR>"]]);
    expect(h.calls.find((call) => call.page === 2)!.reader ?? {}).toEqual({});
    expect(outputs.find((page) => page.pageNumber === 1)).toMatchObject({ tablePageReader: "luna-low" });
    expect(outputs.find((page) => page.pageNumber === 2)?.tablePageReader).toBeUndefined();
  });

  it("falls back to the run's own read when the table read fails or is refused", async () => {
    for (const mode of ["fail", "refuse"] as const) {
      const h = harness(mode);
      const outputs = await h.read();
      const page1 = h.calls.filter((call) => call.page === 1);
      expect(page1.map((call) => call.model)).toEqual([LUNA, GLM]);
      expect(page1[1]!.reader).toEqual({ tableFallback: mode === "refuse" ? "margin" : expect.any(String) });
      // A sent table read that failed gives the page's own read its full bound back; a refusal sent nothing.
      expect(page1[1]!.limits?.afterTablePageRead).toBe(mode === "fail" ? true : undefined);
      expect(outputs.find((page) => page.pageNumber === 1)).toMatchObject({ text: `page 1 by ${GLM}`, tablePageReader: expect.stringMatching(/^fallback:/) });
    }
  });

  it("pauses table reads after repeated failures, so they cannot trip the run's rejection breaker", async () => {
    for (let i = 0; i < TABLE_READ_PAUSE_AFTER_FAILURES; i += 1) await harness("fail").read();
    expect(tablePageReaderPaused()).toBe(true);
    const h = harness("fail");
    await h.read();
    expect(h.calls.map(({ page, model }) => [page, model]).sort()).toEqual([[1, GLM], [2, GLM]]);
  });

  it("DOCSLURP_TABLE_PAGE_READER=off reads every page as before", async () => {
    vi.stubEnv("DOCSLURP_TABLE_PAGE_READER", "off");
    const h = harness();
    await h.read();
    expect(h.calls.map(({ page, model }) => [page, model]).sort()).toEqual([[1, GLM], [2, GLM]]);
  });
});
