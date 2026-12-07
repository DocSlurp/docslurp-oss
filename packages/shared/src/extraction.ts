import { dropRetiredExtractorIds, normalizeDocumentExtractionAliases } from "./extractor-aliases.js";
import { hostPdfExtractorsUnderSandbox } from "./extractors.js";
import { z } from "zod";
import { layoutRegionSchema } from "./layout.js";

export const extractionAdapterSchema = z.enum([
  "auto",
  "dolphin",
]);
export type ExtractionAdapter = z.infer<typeof extractionAdapterSchema>;

export const extractionOutputFormatSchema = z.enum([
  "plain",
  "markdown",
  "djot",
  "html",
]);
export type ExtractionOutputFormat = z.infer<
  typeof extractionOutputFormatSchema
>;

export const extractionResultFormatSchema = z.enum([
  "unified",
  "element_based",
]);
export type ExtractionResultFormat = z.infer<
  typeof extractionResultFormatSchema
>;

/**
 * OCR engine. PP-OCR (worker/src/ocr) is the only one; any engine name stored before it is read as PP-OCR, so older
 * project and run configs still parse.
 */
export const extractionOcrBackendSchema = z.preprocess(
  (value) => (typeof value === "string" ? "ppocr" : value),
  z.literal("ppocr"),
);
export type ExtractionOcrBackend = z.infer<typeof extractionOcrBackendSchema>;

export const extractionOcrModelTierSchema = z.enum(["mobile", "server"]);
export type ExtractionOcrModelTier = z.infer<
  typeof extractionOcrModelTierSchema
>;

export const extractionTokenReductionStrategySchema = z.enum([
  "whitespace",
  "stemming",
]);
export type ExtractionTokenReductionStrategy = z.infer<
  typeof extractionTokenReductionStrategySchema
>;

export const dolphinModeSchema = z.enum(["page", "layout"]);
export type DolphinMode = z.infer<typeof dolphinModeSchema>;

/**
 * Dolphin model flavors. Check each flavor's licence before commercial use: Dolphin-1.5 is MIT, while
 * Dolphin-v2's weights and code are under the Qwen Research Licence (non-commercial use only; commercial use needs
 * a licence from Alibaba Cloud), despite an MIT badge in the upstream README.
 */
export const dolphinModelFlavorSchema = z.enum([
  "Dolphin-0.3B",
  "Dolphin-1.5",
  "Dolphin-v2",
]);
export type DolphinModelFlavor = z.infer<typeof dolphinModelFlavorSchema>;

export const extractionOcrConfigSchema = z.object({
  backend: extractionOcrBackendSchema.default("ppocr"),
  language: z.string().trim().min(2).max(16).default("eng"),
  autoRotate: z.boolean().default(true),
  modelTier: extractionOcrModelTierSchema.default("mobile"),
  padding: z.number().int().min(0).max(100).default(10),
});
export type ExtractionOcrConfig = z.infer<typeof extractionOcrConfigSchema>;

export const extractionImageConfigSchema = z.object({
  enabled: z.boolean().default(false),
  minWidth: z.number().int().min(1).max(4096).default(100),
  minHeight: z.number().int().min(1).max(4096).default(100),
});
export type ExtractionImageConfig = z.infer<
  typeof extractionImageConfigSchema
>;

export const extractionPdfOptionsSchema = z.object({
  extractMetadata: z.boolean().default(true),
  extractImages: z.boolean().default(false),
  allowSingleColumnTables: z.boolean().default(false),
  passwords: z.array(z.string().min(1)).max(8).default([]),
});
export type ExtractionPdfOptions = z.infer<typeof extractionPdfOptionsSchema>;

export const extractionTokenReductionConfigSchema = z.object({
  enabled: z.boolean().default(false),
  strategy: extractionTokenReductionStrategySchema.default("whitespace"),
});
export type ExtractionTokenReductionConfig = z.infer<
  typeof extractionTokenReductionConfigSchema
>;

export const extractionLanguageDetectionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  confidenceThreshold: z.number().min(0).max(1).default(0.5),
});
export type ExtractionLanguageDetectionConfig = z.infer<
  typeof extractionLanguageDetectionConfigSchema
>;

export const extractionPostProcessorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  processors: z.array(z.string().min(1)).max(16).default([]),
});
export type ExtractionPostProcessorConfig = z.infer<
  typeof extractionPostProcessorConfigSchema
>;

export const extractionJsonOptionsSchema = z
  .record(z.string(), z.unknown())
  .nullable()
  .default(null);

/**
 * An OCR language list as three-letter codes (`eng`, `chi_sim`, `chi_sim_vert`, `eng+deu`; the vocabulary Tesseract
 * introduced, kept as the public API and mapped to PP-OCR recognisers in worker/src/ocr/languages.ts): a code with
 * up to two `_suffix` parts, joined by `+`. No paths, flags or other characters.
 */
export const ocrLanguageSchema = z.string().trim()
  .regex(/^[a-z]{3}(_[a-z]{2,5}){0,2}(\+[a-z]{3}(_[a-z]{2,5}){0,2})*$/, "OCR language must be language codes such as eng, chi_sim_vert or eng+deu")
  .max(64);

/**
 * Project OCR language: `auto` detects each page's script and runs the matching installed packs; anything else
 * is language codes. English was the only language before, which turned Arabic, Chinese and Hindi scans into junk.
 */
export const ocrLanguageSettingSchema = z.union([z.literal("auto"), ocrLanguageSchema]);

/**
 * Dolphin options a project may set. The repository and model paths, and the Python binary, come only from the
 * worker environment (DOLPHIN_REPO_PATH, DOLPHIN_MODEL_PATH, DOLPHIN_PYTHON_BIN): a path from a project would
 * let it choose which script the worker runs.
 */
export const dolphinExtractorOptionsSchema = z.object({
  mode: dolphinModeSchema.optional(),
  maxBatchSize: z.number().int().min(1).max(32).optional(),
}).strict();
export type DolphinExtractorOptions = z.infer<typeof dolphinExtractorOptionsSchema>;

/**
 * Option schemas by extractor id. Only these extractors take options; every other id, and every key a schema does
 * not name, is rejected. The worker re-parses each id before handing options to a script (parseExtractorOptions).
 */
export const vmPdfExtractorOptionsSchema = z.object({
  images: extractionImageConfigSchema.strict().optional(),
  /**
   * Read typeset math as LaTeX (inline and display). A project that says nothing asks for it (the worker's
   * DOCSLURP_DOPPLER_MATH_DEFAULT), but no batch reads math unless the deploy gate DOCSLURP_FIRST_PASS_MATH is on (default
   * off, so production does not read math). `false` opts the project out, which saves the math reader's CPU when the gate
   * is on (measured: about a fifth more converter CPU on mixed small documents, about half more on math-dense pages).
   */
  math: z.boolean().optional(),
  pdf: extractionPdfOptionsSchema.pick({ extractImages: true }).strict().optional(),
}).strict();

export const extractorOptionSchemas = {
  "vm-pdf": vmPdfExtractorOptionsSchema,
  dolphin: dolphinExtractorOptionsSchema,
} as const;

/** Extractor options by extractor id (extractorOptionSchemas); unknown ids and keys are rejected. */
export const documentExtractorOptionsSchema = z
  .object({ dolphin: dolphinExtractorOptionsSchema.optional(), "vm-pdf": vmPdfExtractorOptionsSchema.optional() })
  .strict();

/**
 * One extractor's options, validated against its own schema. Throws for an id without an option schema and for any
 * key the schema does not allow, so a stored or hand-built config can never pass unchecked options to a script.
 */
export function parseExtractorOptions(id: string, value: unknown): Record<string, unknown> {
  const schema = (extractorOptionSchemas as Record<string, z.ZodType<Record<string, unknown>>>)[id];
  if (!schema || !Object.hasOwn(extractorOptionSchemas, id)) throw new Error(`extractor ${id} takes no options`);
  return schema.parse(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deletes what a failed parse reports (unknown keys, invalid leaves) until `value` parses; false if it never does. */
function dropInvalid(schema: z.ZodTypeAny, value: Record<string, unknown>, prefix: string, dropped: string[]): boolean {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const parsed = schema.safeParse(value);
    if (parsed.success) return true;
    for (const issue of parsed.error.issues as Array<{ code: string; path: PropertyKey[]; keys?: string[] }>) {
      let node: unknown = value;
      const parents = issue.code === "unrecognized_keys" ? issue.path : issue.path.slice(0, -1);
      for (const segment of parents) node = isPlainObject(node) ? node[segment as string] : undefined;
      if (!isPlainObject(node)) continue;
      const keys = issue.code === "unrecognized_keys" ? (issue.keys ?? []) : issue.path.length ? [String(issue.path.at(-1))] : [];
      if (keys.length === 0) return false;
      for (const key of keys) {
        if (!Object.hasOwn(node, key)) continue;
        delete node[key];
        dropped.push([prefix, ...parents.map(String), key].join("."));
      }
    }
  }
  return schema.safeParse(value).success;
}

/**
 * Reads the `documentExtraction` of a stored pipeline (a project row, a run row) that predates the strict extractor
 * option schemas: drops options for extractor ids without a schema, keys a schema does not allow, invalid option
 * values and an invalid `ocr.language`, and lists every dropped path. Nothing dropped is kept, so a stored
 * `dolphin.repoPath` never reaches a script. Requests stay strict (`documentExtractionConfigSchema` rejects all of
 * these); only reads of stored settings use this, so one stale row cannot fail an org's project list or a run load.
 */
export function sanitizeStoredDocumentExtraction(value: unknown): { value: unknown; dropped: string[] } {
  if (!isPlainObject(value)) return { value, dropped: [] };
  // Retired ids are dropped and reported; configured legacy ids are then rewritten, so a renamed extractor's options are
  // kept under its new id rather than dropped.
  const retired = dropRetiredExtractorIds(value);
  const next: Record<string, unknown> = structuredClone(normalizeDocumentExtractionAliases(retired.value) as Record<string, unknown>);
  const dropped: string[] = retired.dropped.map((entry) => `documentExtraction.${entry}`);
  // A stored host PDF extractor under a sandboxed deployment is dropped (the PDF then takes the sandboxed default), never run.
  const hostPdf = hostPdfExtractorsUnderSandbox(next);
  if (hostPdf.length > 0) {
    if (isPlainObject(next.order) && Array.isArray(next.order.pdf)) {
      delete next.order.pdf;
      dropped.push("documentExtraction.order.pdf");
    }
    for (const key of ["pages", "enrich"] as const) {
      if (Array.isArray(next[key]) && (next[key] as unknown[]).some((id) => id !== "vm-pdf")) {
        next[key] = (next[key] as unknown[]).filter((id) => id === "vm-pdf");
        dropped.push(`documentExtraction.${key}`);
      }
    }
    if (isPlainObject(next.voting) && hostPdf.some((entry) => entry.path[0] === "voting")) {
      // Explicitly the next extractor of the (now vm-pdf-only) order, never a host parser.
      next.voting.secondary = "next-in-order";
      dropped.push("documentExtraction.voting.secondary");
    }
  }
  if (isPlainObject(next.ocr) && next.ocr.language !== undefined && !ocrLanguageSettingSchema.safeParse(next.ocr.language).success) {
    delete next.ocr.language;
    dropped.push("documentExtraction.ocr.language");
  }
  if (next.options !== undefined && next.options !== null && !isPlainObject(next.options)) {
    delete next.options;
    dropped.push("documentExtraction.options");
  } else if (isPlainObject(next.options)) {
    const options = next.options;
    for (const id of Object.keys(options)) {
      const schema = Object.hasOwn(extractorOptionSchemas, id)
        ? (extractorOptionSchemas as Record<string, z.ZodTypeAny>)[id]
        : undefined;
      const prefix = `documentExtraction.options.${id}`;
      if (options[id] === undefined) continue;
      if (!schema || !isPlainObject(options[id]) || !dropInvalid(schema, options[id] as Record<string, unknown>, prefix, dropped)) {
        delete options[id];
        dropped.push(prefix);
      }
    }
  }
  return { value: next, dropped };
}

/**
 * A project policy. The document router can emit the same ordered IDs per document. Configured legacy extractor ids
 * (DOCSLURP_EXTRACTOR_ID_ALIASES, extractor-aliases.ts) are rewritten to their canonical id before validation.
 */
export const documentExtractionConfigSchema = z.preprocess(normalizeDocumentExtractionAliases, z.object({
  target: z.string().min(1).default("document/markdown"),
  enrich: z.array(z.string().min(1)).default([]),
  order: z.record(z.string(), z.array(z.string().min(1)).min(1)).default({}),
  components: z.object({
    tables: z.array(z.string().min(1)).default([]),
    formulas: z.array(z.string().min(1)).default([]),
    images: z.array(z.string().min(1)).default([]),
  }).default({ tables: [], formulas: [], images: [] }),
  pages: z.array(z.string().min(1)).default([]),
  voting: z.object({
    enabled: z.boolean().default(false),
    secondary: z.string().min(1).default("next-in-order"),
  }).default({ enabled: false, secondary: "next-in-order" }),
  options: documentExtractorOptionsSchema.default({}),
  forceOcr: z.boolean().default(false),
  ocr: z.object({
    language: ocrLanguageSettingSchema.default("auto"),
    autoRotate: z.boolean().default(true),
  }).default({ language: "auto", autoRotate: true }),
}).superRefine((config, ctx) => {
  // A sandboxed PDF deployment never lets a project route PDFs to a host parser (fail closed, 400 at the API).
  for (const { path, id } of hostPdfExtractorsUnderSandbox(config)) {
    ctx.addIssue({ code: "custom", path, message: `extractor ${id} parses PDFs on the worker host; this deployment runs PDFs only in the sandboxed extractor (vm-pdf)` });
  }
}));
export type DocumentExtractionConfig = z.infer<typeof documentExtractionConfigSchema>;

export const defaultDocumentExtractionConfig: DocumentExtractionConfig = {
  target: "document/markdown",
  enrich: [],
  order: {},
  components: { tables: [], formulas: [], images: [] },
  pages: [],
  voting: { enabled: false, secondary: "next-in-order" },
  options: {},
  forceOcr: false,
  ocr: { language: "auto", autoRotate: true },
};

export const extractionImageSchema = z.object({
  id: z.string(),
  path: z.string(), // relative to markdown
  description: z.string().nullable().default(null),
  pageNumber: z.number().int().positive(),
  bbox: layoutRegionSchema.nullable().default(null),
});
export type ExtractionImage = z.infer<typeof extractionImageSchema>;

export const extractionChartSchema = z.object({
  id: z.string(),
  path: z.string(),
  description: z.string().nullable().default(null),
  data: z.record(z.string(), z.unknown()).nullable().default(null),
  /** Null when the document has no known pages (the chart is cited like the document's unpaged text). */
  pageNumber: z.number().int().positive().nullable(),
  bbox: layoutRegionSchema.nullable().default(null),
});
export type ExtractionChart = z.infer<typeof extractionChartSchema>;

export const extractionTableSchema = z.object({
  id: z.string(),
  markdown: z.string(),
  rowCount: z.number().int().nonnegative(),
  colCount: z.number().int().nonnegative(),
  pageNumber: z.number().int().positive(),
  bbox: layoutRegionSchema.nullable().default(null),
});
export type ExtractionTable = z.infer<typeof extractionTableSchema>;

export const extractionHeaderSchema = z.object({
  level: z.number().int().min(1).max(6),
  text: z.string(),
  pageNumber: z.number().int().positive().nullable().default(null),
});
export type ExtractionHeader = z.infer<typeof extractionHeaderSchema>;

export const extractionLinkSchema = z.object({
  text: z.string(),
  url: z.string(),
  pageNumber: z.number().int().positive().nullable().default(null),
});
export type ExtractionLink = z.infer<typeof extractionLinkSchema>;

export const extractionContractSchema = z.object({
  documentId: z.string(),
  // Main content
  markdown: z.string(),
  rawText: z.string(),

  // Rich artifacts
  images: z.array(extractionImageSchema).default([]),
  charts: z.array(extractionChartSchema).default([]),
  tables: z.array(extractionTableSchema).default([]),

  // Structure
  headers: z.array(extractionHeaderSchema).default([]),
  links: z.array(extractionLinkSchema).default([]),

  // Features presence
  hasToC: z.boolean().default(false),
  hasLaTeX: z.boolean().default(false),
  hasCode: z.boolean().default(false),
  hasQRCodes: z.boolean().default(false),

  // Metadata & Metrics
  metadata: z.object({
    tokenCount: z.number().int().nonnegative(),
    chunkCount: z.number().int().nonnegative(),
    ocrStats: z
      .object({
        // Informational only. Contracts reconciled before this fix stored no method; one unreadable label must never fail
        // the whole contract (and with it every retry of the document's vision read).
        method: z.string().catch("unknown"),
        confidence: z.number().min(0).max(1),
        pageCount: z.number().int().nonnegative(),
      })
      .nullable()
      .default(null),
    extractionTimeMs: z.number().nonnegative(),
    extractor: z.string(),
    strategy: z.string(),
    plausibilityScore: z.number().min(0).max(1),
    plausibilitySignals: z.object({
      charYield: z.number().min(0).max(1),
      averageWordLengthPlausibility: z.number().min(0).max(1),
      whitespacePlausibility: z.number().min(0).max(1),
      charCount: z.number().int().nonnegative(),
      wordCount: z.number().int().nonnegative(),
    }),
  }),
});
export type ExtractionContract = z.infer<typeof extractionContractSchema>;
