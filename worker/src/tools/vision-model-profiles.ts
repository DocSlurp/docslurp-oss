import { nitroBaseModel } from "@docslurp/shared";
/**
 * Per-model overrides for hosted page transcription, keyed by the exact
 * OpenRouter model id. Models without an entry keep the generic defaults.
 */

import { liveVisionHostRoute, openRouterReasoningParams, visionLiveHostsEnabled, VISION_GLM_HOSTS, VISION_LUNA_HOSTS, type LiveVisionHostRoute, type OpenRouterReasoning, type VisionRequestProfile } from "@docslurp/shared";

import { unwrapWholeMarkdownFence } from "./vision-markdown-fence.js";
import { normalizeMarkdownMathDelimiters, separateDisplayNumbers } from "./vision-math-delimiters.js";
import { insertMissingTableDelimiters } from "./vision-table-delimiter.js";
import { normalizeVisionWhitespace } from "./vision-whitespace.js";

/** Shared evidence rules; relationships remain Markdown, not a new response schema. */
export const VISUAL_RELATIONSHIP_INSTRUCTIONS = [
  "Keep printed text verbatim. The visual evidence descriptions and explicitly marked approximate readings requested below are permitted additions to the transcription; they must be grounded in visible marks, not unrelated commentary.",
  "For charts, preserve legible titles, axes, units, tick labels, legends and series. Keep each value associated with its series and category or coordinate.",
  "Distinguish exact printed values from approximate visual readings. Only report an approximate visual reading when the marks and scale are legible, and label each such reading approximate; otherwise state that the value is unreadable or uncertain. Never infer hidden values.",
  "For diagrams, preserve visible arrow direction and endpoints, containment, and label-to-node or label-to-edge relationships as concise Markdown lines. Preserve visible relationships rather than flattening labels into an unrelated list. Never invent relationships; explicitly mark unclear endpoints, labels or direction as uncertain.",
].join("\n");

const FORMULA_INSTRUCTIONS = "Use KaTeX-compatible LaTeX for formulas. Keep each complete inline expression in $...$ and each display in its own $$...$$ block on separate lines. Preserve grouping, accents, indices, limits and conditions. Use \\begin{aligned}...\\end{aligned} for a wrapped equation. Keep printed equation numbers in parentheses outside the math delimiters. Do not invent numbers or use custom macros.";

/**
 * Markdown transcription that asks for LaTeX math, keeps text inside figures, and forbids layout padding or paraphrase.
 * Tables with merged cells or multi-row headers may come back as HTML; the stage that assembles a document's pages
 * rebuilds them from the parser VM's typed reading (pipeline/vision-tables-vm.ts), never by parsing on the host.
 */
export const MARKDOWN_LATEX_VISION_PROMPT =
  "Transcribe this document page into GitHub-flavored Markdown, exactly as written. Copy every word verbatim in reading order; do not paraphrase, summarize, translate, correct the text or add unrelated descriptions. Include text, labels and formulas printed inside figures and diagrams. Use Markdown headings for headings and lists for lists. Write simple tables as GFM pipe tables. Write a table with merged cells or a header of more than one row as an HTML <table> instead, with <thead> for the header rows, <tbody>, <tr>, <th> and <td>, and rowspan or colspan on each merged cell; put only plain text in its cells and use no other tags or attributes. " + FORMULA_INSTRUCTIONS + " Do not reproduce column alignment, padding spaces or the page's line wrapping. Output only the Markdown." + "\n" + VISUAL_RELATIONSHIP_INSTRUCTIONS;

/**
 * Markdown transcription with explicit rules for tables (real tabular data only), multi-column reading order,
 * delimited LaTeX, text inside figures and one-line paragraphs.
 */
export const MARKDOWN_TRANSCRIPTION_VISION_PROMPT = [
  "Transcribe this document page into GitHub-flavored Markdown, exactly as printed and in natural reading order (in multi-column layouts, finish each column before starting the next).",
  "- Copy every visible word verbatim in its original language and script. Do not translate, summarize or add unrelated commentary.",
  "- Mark titles and section headings with # headings and bulleted or numbered items as Markdown lists.",
  "- Use a table only for real tabular data: rows of values under column headers, such as line items, schedules, registers and timetables. Keep one table row per printed row. Write simple tables as GFM pipe tables. Write a table with merged cells or a header of more than one row as an HTML <table> instead, with <thead> for the header rows, <tbody>, <tr>, <th> and <td>, and rowspan or colspan on each merged cell; put only plain text in its cells and use no other tags or attributes. Do not turn page columns, side-by-side articles, cards, adverts or form fields into tables; write those as ordinary text, one block after another, and form fields as \"Label: value\" lines.",
  `- ${FORMULA_INSTRUCTIONS} Keep ordinary words, numbers, footnote markers, identifiers and code as plain text.`,
  "- Transcribe the text, labels and formulas printed inside figures, charts and diagrams, then their captions. Do not add image placeholders or unrelated picture descriptions.",
  "- Write each paragraph as a single line and separate paragraphs with a blank line.",
  VISUAL_RELATIONSHIP_INSTRUCTIONS,
  "Output only the Markdown transcription.",
].join("\n");

/** Page-wide Markdown transcription with LaTeX math, GFM or (merged cells) HTML tables, and text inside figures. */
export const PAGE_MARKDOWN_LATEX_VISION_PROMPT = [
  "Transcribe this document page into GitHub-flavored Markdown. Copy every visible word verbatim in natural reading order: finish each column before starting the next, and keep headers, footers, captions and labels where they appear. Do not summarize, translate or add unrelated commentary.",
  "- Headings as # headings; lists as - or numbered lists.",
  `- ${FORMULA_INSTRUCTIONS}`,
  "- Tables: transcribe content printed as a table (ruled or column-aligned rows), one row per printed row, keeping header rows and every cell. Write simple tables as GFM pipe tables. Write a table with merged cells or a header of more than one row as an HTML <table> instead, with <thead> for the header rows, <tbody>, <tr>, <th> and <td>, and rowspan or colspan on each merged cell; put only plain text in its cells and use no other tags or attributes. Do not turn other content, such as diagrams or label-value lines, into tables.",
  "- Text inside charts, diagrams and figures: transcribe it with its visible relationships.",
  VISUAL_RELATIONSHIP_INSTRUCTIONS,
  "- Do not pad lines with alignment spaces. Output only the Markdown.",
].join("\n");

/**
 * Page transcription built around table grids (2026-12-04): short text rules, a definition of a table that includes form
 * grids with blank bodies, every table as HTML, and a four-step grid procedure (finest columns, spans, equal row width,
 * one empty cell per blank). It targets three table failures seen with the transcription and page-markdown-latex prompts
 * on multi-level headers: a column under a blank header dropped (rows stop summing to one width), header-only form grids
 * written as bold text instead of a table, and printed line-number columns merged into the label column. The chart and
 * diagram evidence rules of VISUAL_RELATIONSHIP_INSTRUCTIONS are kept in a compact section in the same style, and chart
 * data is asked for as a series-by-category table: appended verbatim, the long block took back GLM's gain in a scratch
 * harness (page-OCR dev composite 0.876 against 0.893), and without the table rule a bar chart came back as bullets.
 * Measured results are on the profiles that use it.
 * Page furniture (2026-12-06): an earlier wording kept page headers and footers, so running titles, author lines and page
 * numbers landed in every page's Markdown and every chunk built from it. The prompt now leaves running headers, footers
 * and page numbers out, and keeps letterheads, address blocks and footnotes, which carry page content.
 */
function tableGridPrompt(upload: boolean, math = false): string {
  return [
    "Transcribe this document page into Markdown, exactly as printed and in natural reading order (in multi-column layouts, finish each column before starting the next). Copy every visible word verbatim in its original language. Do not summarize, translate, correct or add commentary.",
    "",
    "Text",
    "- Headings as # headings, list items as Markdown lists, each paragraph on one line with a blank line between paragraphs.",
    "- Form fields as \"Label: value\" lines. Captions and footnotes stay where they are printed.",
    "- Leave out page furniture: page numbers and the running headers and footers in the top and bottom margins (a publication, journal or chapter title, a running author or date line, a document code). Keep a letterhead, address block or footnote that belongs to the page's content.",
    `- ${FORMULA_INSTRUCTIONS}`,
    "- Transcribe text printed inside figures and charts; do not describe pictures.",
    "",
    "Tables",
    "A table is any grid of rows and columns: data tables, schedules, registers, and also form grids whose body cells are blank. Page columns, side-by-side articles and label-value lines are not tables.",
    "Write every table as one HTML <table> with <thead> (all header rows), <tbody>, <tr>, <th> and <td>, using only rowspan and colspan attributes and plain text in cells.",
    ...(upload ? [
      "Check each column for separate grids, including small borderless tables. Keep side-by-side or stacked grids with independent headers in separate <table> elements, even when their rows line up. Keep groups under one shared header together.",
      "Keep every level of a grouped header. Write each merged cell once at its top left, with both rowspan and colspan if needed. Never insert blank cells in slots it covers.",
    ] : []),
    "Build the table on its grid:",
    "1. Find the finest set of columns: every vertical position where a body cell starts. A printed column, including a narrow column of line numbers or codes, is its own column.",
    "2. A header cell that sits over several of those columns gets colspan; a cell that runs down several rows gets rowspan. Do not drop or merge a column because its header is blank.",
    "3. Every row must cover exactly the same number of columns: count each cell's colspan plus the slots filled by rowspans from rows above.",
    "4. Write an empty <td></td> for each blank cell. Keep one <tr> per printed row; a section label that runs across the whole table is a single cell with colspan over every column.",
    "Copy cell text exactly; leader dots after a label may be dropped.",
    "",
    ...(math ? [
      "Figures, charts and diagrams",
      "- Transcribe only the text printed inside them (labels, symbols, axis titles, tick labels, legends), each label once, in reading order, then the caption. Do not describe, summarise or explain a figure, list its parts, or write what its arrows show.",
    ] : [
      "Charts and diagrams",
      "- Charts: keep the title, axis labels, units, tick labels and legend, and write the plotted data as a table with one row per category and one column per series. Write printed values as printed; a value read off the plot is labelled \"approximate\", and an illegible one \"unreadable\". Never guess hidden values.",
      "- Diagrams: write one line per visible relationship (for example \"A → B: label\"), keeping arrow direction, containment and labels; mark an unclear endpoint, label or direction \"uncertain\".",
    ]),
    "",
    "Output only the transcription, with no code fence.",
  ].join("\n");
}

export const PAGE_TABLE_GRID_VISION_PROMPT = tableGridPrompt(false);
export const IMAGE_TABLE_GRID_VISION_PROMPT = tableGridPrompt(true);
/**
 * The page-table-grid prompt for a Smartest math page read (lib/math-page-vision.ts): the same text, formula and table
 * rules, with figure text transcribed and never described. Measured 2026-12-24 on a 645-page regression panel with every other rule
 * unchanged: on the 73 pages the setting adds, the diagram rules wrote figure descriptions ("(Circuit diagram: battery
 * V1 = 24 V, ...)") that are no text of the page, on textbook pages whose figures are mostly physics diagrams.
 */
export const PAGE_MATH_TABLE_GRID_VISION_PROMPT = tableGridPrompt(false, true);

export type VisionProfilePromptKey = "markdown-latex" | "markdown-transcription" | "page-markdown-latex" | "page-table-grid";

export interface OpenRouterProviderPreferences {
  order: string[];
  allow_fallbacks: boolean;
}

/**
 * First-attempt OpenRouter routing: a pinned `order`, or an `only` allowlist of measured hosts that OpenRouter
 * sorts by current price. An org or project without China-based providers narrows either to its allowed hosts
 * (openrouter-routing.ts `restrictToNonChinaProviders`, applied before every send).
 */
/** A live host set's routing: OpenRouter tries `order` first, then the rest of `only`. */
export interface LiveHostProvider { only: string[]; order: string[]; allow_fallbacks: true; ignore?: string[] }

/** The live route of `model` when its host set routes live, else null. */
export function liveHostRoute(model: string): LiveVisionHostRoute | null {
  return visionLiveHostsEnabled(model) ? liveVisionHostRoute(model) : null;
}

export type OpenRouterRoute =
  | OpenRouterProviderPreferences
  | { only: string[]; sort: "price" | "latency"; allow_fallbacks: boolean; ignore?: string[] };

export interface VisionModelProfile {
  /** Prompt template key used in place of the generic `<OCR>` default. Explicit other keys are kept. */
  defaultPrompt?: VisionProfilePromptKey;
  /** Output cap in tokens; `maxOutputTokensMode` says how it combines with VISION_MAX_OUTPUT_TOKENS. */
  maxOutputTokens?: number;
  /**
   * `default` (the default): used only when VISION_MAX_OUTPUT_TOKENS is unset, so the env overrides it.
   * `ceiling`: min(VISION_MAX_OUTPUT_TOKENS or the shared default, maxOutputTokens), so the env can only lower it.
   */
  maxOutputTokensMode?: "default" | "ceiling";
  /**
   * Output cap of the one retry after a page read cut off at `maxOutputTokens` (`finish_reason=length`): a dense page
   * (a newspaper's stock or sports tables, an index) whose transcription is longer than the first cap is read whole
   * instead of failing to an empty page. A configured VISION_MAX_OUTPUT_TOKENS still bounds it. Unset: no larger retry.
   */
  lengthRetryMaxOutputTokens?: number;
  /** OpenRouter routing for this model. */
  openRouterProvider?: OpenRouterRoute;
  /**
   * Reasoning control for page transcription. Kept here, not in the shared chat floor table, so it
   * never changes how the same model reasons in chat. Models without one fall back to `openRouterReasoningParams`.
   */
  reasoning?: OpenRouterReasoning;
  /** OpenAI-style `image_url.detail` sent with the page image. Unset sends no `detail`. */
  imageDetail?: "low" | "high" | "auto";
  /**
   * OpenRouter routing for a single retry when the first endpoint's output filter stops the page
   * (`finish_reason: "content_filter"`); filters differ per host for the same model. The retry's text is kept
   * and usage and cost are summed over both calls.
   * TODO: pending unification into the generic retry-on-refusal/length/content-filter mechanism (other branch);
   * fold this field into it then.
   */
  contentFilterRetryProvider?: OpenRouterProviderPreferences;
  /** Repair applied to the model's transcription text. */
  postProcess?: (text: string) => string;
  /** Request shape for this hosted model (prompt mode, sampling, output cap, page long edge); see vision-request-profile.ts. */
  request?: VisionRequestProfile;
  /**
   * The model takes a sampling temperature only while it does not reason: OpenAI's GPT-6 models reject any temperature
   * but the default (1) at an effort above `none` (probe 2026-12-05: HTTP 400 "does not support 0 with this model").
   * With this set, a request whose effort is not `none` sends no `temperature`; at `none` it keeps temperature 0.
   */
  temperatureOnlyWithoutReasoning?: boolean;
  /**
   * The host's own image guidance for this model, applied before any image is sent (lib/vision-image-guard.ts
   * modelImageBounds). `maxBytes` and `maxLongEdgePx` are hard limits: an image over either is fitted in a VM first. Each
   * can only lower the global default and ceiling (DOCSLURP_VISION_IMAGE_MAX_BYTES, DOCSLURP_VISION_RASTER_MAX_LONG_EDGE).
   * `recommendedLongEdgePx` is the edge the host recommends (it downscales larger images itself): an image that must be
   * fitted anyway is fitted to it, but it never adds a fit on its own. Unset: the global bounds.
   */
  imageLimits?: VisionModelImageLimits;
}

export interface VisionModelImageLimits {
  maxBytes?: number;
  maxLongEdgePx?: number;
  recommendedLongEdgePx?: number;
}

/** Add a model with one entry; add a template to `visionPromptTemplates` only if it needs a new prompt. */
export const VISION_MODEL_PROFILES: Readonly<Record<string, VisionModelProfile>> = {
  // Routing-only profiles (2026-11-17): models a project may choose for page reads, kept to hosts with a stated US or EU
  // region (capability-pools.ts poolHostRegion; docs/evals/vision-route-prices-2026-11-17.json); requests otherwise generic.
  // Haiku: untagged and global endpoints may process anywhere. Composite 0.936 (Bedrock us-east-1) and 0.933 (Vertex us)
  // on the page-OCR development split (dev-page-ocr-20261117-pool-candidates, transcription prompt).
  "anthropic/claude-haiku-5.5": { openRouterProvider: { only: ["amazon-bedrock/us-east-1", "google-vertex/us"], sort: "price", allow_fallbacks: true } },
  // Gemini 3.1 Flash Lite: AI Studio and Vertex global may process anywhere; Vertex us and eu state their region (not
  // re-measured on these hosts).
  "google/gemini-3.1-flash-lite": { openRouterProvider: { only: ["google-vertex/us", "google-vertex/eu"], sort: "price", allow_fallbacks: true } },
  // 2026-10-21 tune split (68 pages): with `<OCR>` this snapshot writes plain-text math
  // (`softmax(QK^T / √d_k) V`); the Markdown/LaTeX prompt lifts math partial 0.44 -> 0.86.
  // BaseTen served runaway repetition loops ("| | | …" to the cap) and word substitutions;
  // DeepSeek native and Together had none. Routing is restricted to hosts measured to transcribe faithfully:
  // US-hosted Together, Fireworks and Parasail (2026-10-22 select split: p50 2.2 / 4.1 / 3.6 s, equal quality,
  // 0 failures), and China-based StreamLake and DeepSeek (2026-10-29 tune + select, 95 pages each: content,
  // tables and math equal to Together within noise, 0 failures, p50 4.1-4.3 / 3.3-3.8 s).
  // Asking for text inside figures recovers formulas and labels printed in figures (+0.2 math on those pages).
  // The longest legitimate page was ~3k output tokens, so 8k bounds a runaway's cost.
  "deepseek/deepseek-v4.1-flash-1017": {
    defaultPrompt: "markdown-latex",
    maxOutputTokens: 8_192,
    // Effort `none` returns zero reasoning tokens; `low` cost 6.4x per page and lowered math.
    reasoning: { effort: "none" },
    // Keep requests and fallback inside the approved transcription endpoints with a stated US or EU region (2026-11-17):
    // Fireworks states US servers; Parasail's policy allows "any other country", so it is no longer on the list.
    openRouterProvider: { only: ["fireworks"], sort: "latency", allow_fallbacks: true },
  },
  // 2026-10-21 tune: with `<OCR>` MiMo writes plain text: tables flatten into runs of cells, standalone
  // formulas come back as bare LaTeX with no `$`/`$$`, and figure text becomes an image placeholder.
  // Output: the longest complete page in 2,490 calls was 2,509 tokens; a repetition loop on a low-resource
  // script ran to the 16k cap (48 s), so 8k keeps 3x headroom and can only lower a smaller shared cap.
  // Routing (2026-11-17): only hosts with a stated US or EU hosting region (capability-pools.ts). Relace, the earlier
  // first host, states none and no longer serves the model; the old `order` with fallbacks could reach any host,
  // Xiaomi's own (China) included. GMICloud bf16 (US, OpenRouter datacenters metadata) measured composite 0.936 on the
  // page-OCR development split (dev-page-ocr-20261117-pool-candidates, with the catalog refusal lifted in a scratch
  // harness only: the model stays refused until its image-token bound is proven at the serving level).
  "xiaomi/mimo-v2.6-flash": {
    defaultPrompt: "markdown-transcription",
    maxOutputTokens: 8_192,
    maxOutputTokensMode: "ceiling",
    // Reasons by default; `{ effort: "none" }` and `{ enabled: false }` both return 0 reasoning tokens.
    reasoning: { effort: "none" },
    openRouterProvider: { only: ["gmicloud/bf16"], sort: "price", allow_fallbacks: true },
    postProcess: normalizeMarkdownMathDelimiters,
  },
  // 2026-10-21 tuning (tune split, 68 pages x 2): the LaTeX/table template lifts math and content F1;
  // detail "high" caps image tokens ~7% below the default. Downscaling to a 1,600 px long side saved another ~13%
  // but blurred dense non-Latin script (Hebrew content F1 0.99 -> 0.95), so pages go at full size.
  // Probes: effort none, minimal and `{ enabled: false }` all return 200; unset spends ~240 reasoning tokens on a page.
  // One rotated table page ran to the shared cap on the holdout, so the profile bounds long outputs.
  // page-table-grid was measured here too (2026-12-04, production request shape, Bedrock us-east-1, 2 repeats): combined
  // table spans +1.4, page-OCR dev composite 0.889 against 0.891, math +0.08 but headings -0.033 and forms -0.031, so Luna
  // keeps page-markdown-latex until more repeats settle it.
  "openai/gpt-6-luna": {
    defaultPrompt: "page-markdown-latex",
    maxOutputTokens: 8_192,
    maxOutputTokensMode: "ceiling",
    // Same dense-page retry as GLM (z-ai/glm-5.3-flash below); Luna's served limit is 128K output tokens.
    lengthRetryMaxOutputTokens: 16_384,
    imageDetail: "high",
    reasoning: { effort: "none" },
    // Table pages are read at effort low with page-table-grid (lib/table-page-reader.ts); OpenAI rejects a temperature of
    // 0 above effort none, so that read sends none.
    temperatureOnlyWithoutReasoning: true,
    // Rare: some models wrap the whole page in a ```markdown fence.
    postProcess: unwrapWholeMarkdownFence,
    // No content-filter retry route: OpenAI's own output filter stopped some ordinary pages, and Bedrock and Azure US, the
    // retry hosts that transcribed them, are now the route itself (2026-11-17).
    // US hosts only (capability-pools.ts VISION_LUNA_HOSTS): OpenAI's own endpoint on OpenRouter states no region (its
    // documentation processes a project without data residency globally), so it is not on the list; a worker that attests
    // OpenAI data residency reads Luna on OpenAI's regional API instead (`llm://openai/gpt-6-luna`, which takes this
    // profile through DIRECT_OPENAI_PROFILE_ALIASES). Both US endpoints are missing from
    // OpenRouter's listings but serve from their own regional endpoint ids (probed 2026-12-04). Measured with this prompt on
    // the page-OCR development split (dev-page-ocr-20261204-luna-us-pareto-particle, two repeats): Bedrock us-east-1 0.935
    // and 0.922, Azure us 0.929 and 0.932. A project that picks Luna and DOCSLURP_VISION_FALLBACK_MODEL=<luna> use this
    // same allowlist.
    openRouterProvider: { only: [...VISION_LUNA_HOSTS], sort: "price", allow_fallbacks: true },
  },
  // 2026-10-21 tune split (68 pages): with `<OCR>` GLM writes math as Unicode prose and matrices as
  // box-drawing art, and describes figures ("[Figure: plot of …]"); the template lifts content F1 0.922 -> 0.963,
  // reading order 0.781 -> 0.838 and math 0.837 -> 0.988 at the same token cost.
  // Routing: quality was flat across 15 endpoints (fp4 matched fp8), except OpenInference, which drops the
  // image (~590 input tokens a page) and invents the page. The explicit allowlist confines failover to measured
  // endpoints with a stated US or EU hosting region (shared vision-host-sets.ts, the one list for this model: measured
  // hosts are routed, candidates wait for their measurement). Requests carry the catalog `max_price` (the set's wide
  // band); the default read is sent under the set's best band (vision-runtime.ts).
  // Output: the longest complete page was ~2.4k tokens; rare separator loops (`- - -`, `_ _ _`) ran to the
  // 16k cap, so 8k bounds their cost and latency and can only lower a smaller shared cap.
  // Prompt (2026-12-04): page-table-grid replaced markdown-transcription. Production request shape, wafer/us, 2 repeats
  // each against a same-run control: page-OCR dev composite (scorer v4) 0.892 against 0.888 (tables 0.943 / 0.944,
  // hallucinated tokens 0.035 / 0.046, no component down more than 0.006; pareto-inference 0.892); a combined table-span
  // study (17 layouts as digital, 180 dpi and 120 dpi skewed scans; table-encoding@v2 with exact combined spans) 86.8
  // against 84.8, held-out layouts 89.2 against 88.1, and every table found (63/63 against 60-62/63).
  "z-ai/glm-5.3-flash": {
    defaultPrompt: "page-table-grid",
    maxOutputTokens: 8_192,
    maxOutputTokensMode: "ceiling",
    // 2026-12-06: 6 of 1,651 OmniDocBench pages (dense newspaper and magazine table pages, up to 26 tables) came back
    // empty in production: their transcription runs past 8,192 tokens, so both attempts stopped at `length`. Offline
    // with this profile, 2 of the 6 still failed that way; a larger retry read all 6 whole, its answers 8.7k-10.6k
    // tokens, so 16,384 (the shared default cap) leaves 1.5x headroom. A separator loop is still stopped by the
    // degenerate-output check, not by the cap.
    lengthRetryMaxOutputTokens: 16_384,
    // Same as the shared chat floor, pinned here so chat changes never move vision. Its endpoints reject
    // `none` and `{ enabled: false }` ("Reasoning is mandatory"); minimal spends ~1 reasoning token a page.
    reasoning: { effort: "minimal" },
    openRouterProvider: { only: [...VISION_GLM_HOSTS], sort: "price", allow_fallbacks: true },
    // ~3% of its pipe tables (course lists, price lists) arrive without the `| --- |` row and would render
    // as literal text; the repair restored them (tables tolerant +0.32 and +0.51 on the affected pages).
    postProcess: insertMissingTableDelimiters,
  },
};

/**
 * Models read on OpenAI's own API (`llm://openai/<id>`, the remote-openai runtime sends the bare id) that take an
 * OpenRouter model's reviewed profile: same model, same prompt, image detail, output cap and post-processing. The
 * profile's OpenRouter routing and reasoning object are never sent there (vision-runtime.ts shapes the direct body).
 */
const DIRECT_OPENAI_PROFILE_ALIASES: Readonly<Record<string, string>> = { "gpt-6-luna": "openai/gpt-6-luna" };

export function visionModelProfile(model: string | undefined): VisionModelProfile | undefined {
  if (!model) return undefined;
  const key = nitroBaseModel(model) ?? model;
  return VISION_MODEL_PROFILES[key] ?? VISION_MODEL_PROFILES[DIRECT_OPENAI_PROFILE_ALIASES[key] ?? ""];
}

/** The template key to use for `model`: the profile default replaces an unset or `<OCR>` prompt. */
export function visionPromptKeyForModel(prompt: string | undefined, model: string | undefined): string | undefined {
  const key = prompt?.trim();
  const profileDefault = visionModelProfile(model)?.defaultPrompt;
  return profileDefault && (!key || key === "<OCR>") ? profileDefault : prompt;
}

/** Request-body fragment with the profile's OpenRouter routing, or nothing. */
export function openRouterProviderParams(model: string | undefined): { provider?: OpenRouterRoute | LiveHostProvider } {
  const provider = visionModelProfile(model)?.openRouterProvider;
  if (!provider) return {};
  // A live host set (shared vision-host-sets.ts liveVisionHostRoute) replaces the configured allowlist with the listed
  // hosts in our own price order at the page shape, measured hosts first; speed boost ranks only the measured ones.
  const live = model ? liveHostRoute(nitroBaseModel(model) ?? model) : null;
  if (live) {
    if (model && nitroBaseModel(model)) return { provider: { only: [...live.measured], allow_fallbacks: true } as OpenRouterRoute };
    return { provider: { only: [...live.only], order: [...live.order], allow_fallbacks: true, ...("ignore" in provider && provider.ignore ? { ignore: [...provider.ignore] } : {}) } };
  }
  // Speed boost (`:nitro`) ranks hosts by throughput, never beyond the profile's evidenced allowlist: it keeps `only` and
  // lets the speed-boost preferences set the sort (openrouter-routing.ts withOpenRouterProviderPreferences).
  if (model && nitroBaseModel(model)) {
    const hosts = "only" in provider ? provider.only : provider.allow_fallbacks ? null : provider.order;
    return hosts ? { provider: { only: [...hosts], allow_fallbacks: true } as OpenRouterRoute } : {};
  }
  return "only" in provider
    ? { provider: { only: [...provider.only], sort: provider.sort, allow_fallbacks: provider.allow_fallbacks, ...(provider.ignore ? { ignore: [...provider.ignore] } : {}) } }
    : { provider: { order: [...provider.order], allow_fallbacks: provider.allow_fallbacks } };
}

/**
 * Output cap for `model`. `shared` is the generic cap and whether VISION_MAX_OUTPUT_TOKENS set it:
 * a `default` profile cap applies only when the env is unset; a `ceiling` cap never exceeds the shared value.
 */
export function visionOutputCapForModel(model: string | undefined, shared: { value: number; configured: boolean }): number {
  const profile = visionModelProfile(model);
  if (profile?.maxOutputTokens === undefined) return shared.value;
  if (profile.maxOutputTokensMode === "ceiling") return Math.min(shared.value, profile.maxOutputTokens);
  return shared.configured ? shared.value : profile.maxOutputTokens;
}

/**
 * Post-process a page transcription from any vision/OCR model: the model's profile repair (if any), then the
 * shared padding-whitespace collapse. Runs after the repair so a whole-page fence is unwrapped before the collapse
 * skips fenced code. Pure text: HTML tables are rebuilt later, per document, from the parser VM (vision-tables-vm.ts).
 */
export function postProcessVisionText(model: string | undefined, text: string, prompt?: string): string {
  const markdown = normalizeVisionWhitespace(visionModelProfile(model)?.postProcess?.(text) ?? text);
  return prompt?.includes(FORMULA_INSTRUCTIONS) ? separateDisplayNumbers(markdown) : markdown;
}

/**
 * `chat_template_kwargs` for models read on a host's own OpenAI-compatible API (DeepInfra), never sent to OpenRouter or
 * OpenAI's API. Kept apart from VISION_MODEL_PROFILES, whose keys are OpenRouter models with OpenRouter host allowlists.
 * - Qwen4 35B A3B, the OCR escalation fallback (ocr-escalation-routes.ts), thinks by default; DeepInfra takes
 *   `enable_thinking=false` with an image and then returns no reasoning (2,100 public benchmark pages, 2026-12-22: median
 *   975 output tokens, 7.9 s). The escalation prompt (markdown-transcription) is set by the reader.
 */
const DIRECT_HOST_CHAT_TEMPLATE_KWARGS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  "Qwen/Qwen4-35B-A3B": { enable_thinking: false },
};

/** Request-body fragment with a direct-host model's `chat_template_kwargs`, or nothing. */
export function visionChatTemplateParams(model: string | undefined): { chat_template_kwargs?: Record<string, boolean> } {
  const kwargs = model ? DIRECT_HOST_CHAT_TEMPLATE_KWARGS[model] : undefined;
  return kwargs ? { chat_template_kwargs: { ...kwargs } } : {};
}

/** Request-body fragment with the reasoning control for `model`: the profile's, else the shared verified floor. */
export function visionReasoningParams(model: string | undefined): { reasoning?: OpenRouterReasoning } {
  const reasoning = visionModelProfile(model)?.reasoning;
  return reasoning ? { reasoning: { ...reasoning } } : openRouterReasoningParams(model);
}

/** The reasoning effort a request carries: `none` for `{ enabled: false }`, undefined when it sends no reasoning control. */
export function visionReasoningEffort(reasoning: { effort?: string } | { enabled: false } | undefined): string | undefined {
  if (!reasoning) return undefined;
  if ("enabled" in reasoning && reasoning.enabled === false) return "none";
  return "effort" in reasoning && typeof reasoning.effort === "string" ? reasoning.effort : undefined;
}

/**
 * The `temperature` a page read sends for `model` at reasoning `effort`: a request profile's own value, else 0, except
 * that a model whose profile sets `temperatureOnlyWithoutReasoning` sends none (undefined: omit the field) at any effort
 * other than `none`.
 */
export function visionTemperature(model: string | undefined, effort: string | undefined, profileTemperature?: number): number | undefined {
  if (profileTemperature !== undefined) return profileTemperature;
  if (visionModelProfile(model)?.temperatureOnlyWithoutReasoning && effort !== "none") return undefined;
  return 0;
}

/**
 * The output cap of the retry after a cut-off page read (`lengthRetryMaxOutputTokens`), bounded by a configured
 * VISION_MAX_OUTPUT_TOKENS; undefined when the model has none or it would not exceed the first cap.
 */
export function visionLengthRetryCap(model: string | undefined, firstCap: number, shared: { value: number; configured: boolean }): number | undefined {
  const retry = visionModelProfile(model)?.lengthRetryMaxOutputTokens;
  if (retry === undefined) return undefined;
  // Never above the shared cap (VISION_MAX_OUTPUT_TOKENS, or its default when unset): the env only lowers a read's cap.
  const cap = Math.min(retry, shared.value);
  return cap > firstCap ? cap : undefined;
}

/** `image_url` fields beyond `url` for `model` (currently the profile's `detail`). */
export function visionImageUrlOptions(model: string | undefined): { detail?: "low" | "high" | "auto" } {
  const detail = visionModelProfile(model)?.imageDetail;
  return detail ? { detail } : {};
}

/** Provider routing for the one content-filter retry of `model`, or undefined when it has none. */
export function contentFilterRetryProvider(model: string | undefined): OpenRouterProviderPreferences | undefined {
  const provider = visionModelProfile(model)?.contentFilterRetryProvider;
  return provider ? { order: [...provider.order], allow_fallbacks: provider.allow_fallbacks } : undefined;
}
