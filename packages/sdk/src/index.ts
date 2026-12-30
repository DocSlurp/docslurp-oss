import { safeHttpFailure, retryAfterSeconds } from "./http-failure.js";
/** The reviewed message of a 403 `editor_required` (`DocSlurpApiError.code`): the caller may see but not change the project. */
export { EDITOR_REQUIRED_MESSAGE } from "./http-failure.js";
import { readSse } from "./sse.js";
import { searchResultId, type SearchStreamEvent } from "./search-stream.js";
export * from "./search-stream.js";
import { assertBrowserSafeApiKey, assertSecureApiOrigin } from "./keys.js";
export { apiKeyKind, assertBrowserSafeApiKey, assertSecureApiOrigin, PRIVATE_API_KEY_PREFIX, PUBLIC_API_KEY_PREFIX, UnsafeApiKeyError, type ApiKeyKind } from "./keys.js";
import type { RunProgressSnapshot, ProjectState, OrganizationRecord, OrganizationDetails, OrganizationAccess, OrganizationMembership, OrganizationMember, OrganizationRole, OrganizationApiKey, CreateOrganizationInput, UpdateOrganizationInput, OrganizationInvite, CreateOrganizationInviteInput } from "./state.js";
export type * from "./state.js";
import type { IngestReport } from "./ingest-report.js";
export type * from "./ingest-report.js";
import type { DocumentVersionEntry, DocumentViewerPayload, WorkspaceIngestVersion } from "./document.js";
export type * from "./document.js";

/** One `search.results` frame is the whole search response, so the search stream accepts far larger frames than other streams (1 MiB). */
const SEARCH_STREAM_MAX_FRAME_BYTES = 32 * 1_048_576;

export type DocSlurpFetch = typeof fetch;

/** Mirrors projectTemplateKeySchema on the server. */
export type ProjectTemplateKey =
  | "legal-contracts"
  | "medical-records"
  | "financial-reports"
  | "engineering-docs"
  | "meeting-notes";

export type JsonObject = Record<string, unknown>;

export type IndexingMode = "full" | "map" | "visual";

/**
 * Extraction option for a request (`pipeline.quality`): `native` (default) reads the text layer and structure of
 * digital files and keeps scans and images as page images, not read (lowest price); `ocr` adds OCR for scanned PDF
 * pages and image files, and a second read of table regions on PDF pages (where the deployment enables it); `vision` sends every page that needs a read
 * (scans, images, hard math, layouts or fonts) to a vision model. `vision` above the project's option needs project
 * editor rights or an API key with the `pipeline:billed-features` scope. Prices: https://docslurp.io/pricing
 */
export type ExtractionOption = "native" | "ocr" | "vision";

/**
 * The stored quality level the API reads back (`project.extraction.quality`): `fastest` covers Text Extraction and OCR
 * (`readScans` tells them apart), `smartest` is Vision Parsing. Also accepted on input as `native`/`ocr` and `vision`.
 */
export type Quality = "fastest" | "smartest";

/**
 * Figures and charts (`pipeline.visuals`), an ordered ladder: `none`; `figures` (PDF figures as files); `charts` (also
 * chart data from files that carry it, no model, no charge); `charts-ai` (also reads other charts with AI, billed per
 * chart). Unset: the deployment's default for the caller (`ProjectRecord.visualsDefaults`). Replaces `figures` and
 * `chartExport.tier`.
 */
export type Visuals = "none" | "figures" | "charts" | "charts-ai";

/**
 * @deprecated The former quality words; use {@link Quality}: `balanced` and `auto` are `fastest`, `fast` is `fastest`
 * with `readScans: false`, `smart` and `good` are `smartest`. Still accepted; the server answers with a `Deprecation`
 * header and `warnings`.
 */
export type LegacyQualityMode = "fast" | "auto" | "good" | "balanced" | "smart";

/** A quality value the API accepts: an {@link ExtractionOption}, a stored {@link Quality}, or a deprecated {@link LegacyQualityMode} word. */
export type QualityMode = ExtractionOption | Quality | LegacyQualityMode;

/** A deprecated request field the server mapped (its `Deprecation: true` response carries these in `warnings`). */
export type DeprecatedFieldWarning = { code: "deprecated_field"; field: string; replacement: string; message: string };

/** A project's extraction settings in the current names (`ProjectRecord.extraction`). */
export type ExtractionSettings = { quality: Quality; /** `fastest` only: false keeps scans as page images. */ readScans?: boolean; visuals: Visuals | null };

/** What unset visuals run as on this deployment per origin, and the rungs a caller may choose (`ProjectRecord.visualsDefaults`). */
export type VisualsDefaults = { app: Visuals; machine: Visuals; available: Visuals[] };

/** A lowering a run recorded: by the project's privacy mode, a deployment switch, the vision profile, or a replay cap. */
export type ExtractionCap = { field: "quality" | "visuals"; from: string; to: string; reason: "privacy" | "switch" | "profile" | "replay" | string };

/** What a run executes (`ProjectRun.extraction`): its stamp, or for older runs its settings mapped on read (`legacy: true`). */
export type RunExtraction = { quality: Quality; visuals: Visuals; readsPages: boolean; capsApplied: ExtractionCap[]; legacy: boolean };

/**
 * Auto ladder rung (`pipeline.ladder`): `fast` reads the text layer only; `ocr` transcribes pixels (scans, table rescue)
 * with OCR or plain page transcription; `intelligent` lets a vision model read figure pages (charts, diagrams, images).
 * Docs: https://docslurp.io/docs/extraction/auto-ladder
 */
export type LadderRung = "fast" | "ocr" | "intelligent";

/**
 * Auto ladder limits (`pipeline.ladder`), applied in `auto` quality only. `maxRung` is the highest rung any page may be
 * read on and holds the quality level: `ocr` (the default) is `fastest`, `fast` is `fastest` with `readScans: false`,
 * `intelligent` is `smartest`; prefer `quality` and `readScans`. `maxEscalationShare.aboveFast` / `.aboveOcr` (0..1, unset by default) cap the share of
 * each document's pages read above `fast` / above `ocr` (floor of share x pages, at least 1 while above 0). Set either to
 * null to remove it. A non-editor's per-upload override can only tighten the project's limits.
 */
export type PipelineLadder = {
  maxRung?: LadderRung;
  maxEscalationShare?: { aboveFast?: number | null; aboveOcr?: number | null } | null;
};

export type ProjectRecord = JsonObject & {
  id: string;
  name: string;
  /** Mode new uploads use; always "full" while deferred indexing is unavailable. */
  indexingMode?: IndexingMode;
  /** Searchable pages (indexed pages of deferred documents plus all pages of full-mode documents). */
  indexedPageCount?: number;
  /** False when the service has deferred indexing profiles off; hide indexing controls. */
  deferredIndexingAvailable?: boolean;
  /** Quality and visuals in the current names (the stored `pipeline` keeps the deprecated fields during the window). */
  extraction?: ExtractionSettings;
  /** What unset visuals run as on this deployment, and the rungs a caller may choose. */
  visualsDefaults?: VisualsDefaults;
  /** Present when the request used a deprecated field. */
  warnings?: DeprecatedFieldWarning[];
};

export type RetrievalStage = "chunk" | "page-text" | "map-node" | "page-image";

/** Per-search stats for deferred projects: pages parsed on demand for this query. */
export type DeferredSearchStats = {
  temperature: "cold" | "warm" | "hot";
  candidatePages: number;
  indexedCandidatePages: number;
  materializedPages: number;
  pendingPages: number;
  materializeMs: number;
  creditsSpent: number;
  routerUsed: boolean;
  fallbackUsed: boolean;
  stoppedBy: "policy" | "credits" | "deadline" | null;
};

export type MaterializationPolicy = {
  maxPagesPerQuery: number;
  maxCreditsPerQuery: number;
  maxPagesPerDay?: number;
  deadlineMs: number;
  allowFullIndexRequest: boolean;
  allowAgentDiscovery: boolean;
  mapRouter: "off" | "auto" | "always";
};

export type CreateCapabilityInput = {
  projectIds?: string[];
  policy?: Partial<MaterializationPolicy>;
  ttlSeconds?: number;
  boundClientKeyId?: string;
  allowedOrigins?: string[];
};

export type FullIndexResponse = { runId: string; pages: number; estimatedCredits: number | null; billing?: "enforced" | "disabled"; job?: JobStatus };

export type JobKind = "reindex" | "full-index" | "backfill" | "graph-rebuild" | "summary-tree-backfill" | "reprocess";
export type JobState = "queued" | "blocked" | "processing" | "completed" | "failed" | "cancelled";

/** Work estimate. With billing disabled (self-hosted) `credits` is null; pages and time still apply. */
export type CostEstimate = {
  pages: number;
  documents: number;
  billing: "enforced" | "disabled";
  credits: { low: number; high: number } | null;
  seconds: { low: number; high: number } | null;
  basis: string;
};

/** A background job queued by a mutation. `estimate` is the same estimate `estimateUrl` returns (null when the work has none). */
export type JobStatus = {
  id: string;
  kind: JobKind;
  status: JobState;
  /**
   * Why the job is blocked. `unavailable` (the deployment has the feature paused) and `capacity` (the model provider
   * cannot take more work right now) clear on their own: the job resumes without a new request.
   */
  reason?: "credits" | "budget" | "policy" | "unavailable" | "capacity";
  queue: { position: number | null; ahead: number | null };
  runIds: string[];
  estimate: CostEstimate | null;
  estimateUrl?: string;
  statusUrl: string;
};

/** What a summary tree backfill would cover and cost. Ranges are wide until finished builds calibrate them. */
export type SummaryTreeBuildEstimate = {
  /** Documents without a tree search can read. */
  documents: number;
  /** Of those, documents long enough to get a tree; the rest are marked skipped without a model call. */
  documentsToBuild: number;
  pages: number; leaves: number; nodes: number; modelCalls: number; inputTokens: number; outputTokens: number;
  costCents: number; costCentsLow: number; costCentsHigh: number;
  /**
   * What the cost figures (and the job's `maxCostCents` cap) count. `billed`: credits billed to the organization, one
   * summary tree unit per summary model call. `provider`: the model's own cost, on a deployment that does not charge.
   */
  costBasis: "billed" | "provider";
  seconds: number; secondsLow: number; secondsHigh: number;
  basis: "observed" | "default";
};

/** A summary tree backfill job (`startSummaryTreeBackfill`). */
export type SummaryTreeJob = {
  id: string;
  projectId: string;
  status: "queued" | "running" | "blocked" | "completed" | "failed" | "cancelled";
  /** While `blocked`: the deployment paused building, the model provider cannot take more work, the organization may not spend, the project's policy does not allow the summary model, or the deployment has no price for the tree (`unpriced`). */
  blockedReason: "build-off" | "balance" | "credits" | "policy" | "unpriced" | null;
  estimate: SummaryTreeBuildEstimate | null;
  /** The cap the job was started with, in cents. */
  maxCostCents: number;
  documentsTotal: number; documentsReady: number; documentsSkipped: number; documentsPartial: number;
  nodesBuilt: number; modelCalls: number; inputTokens: number; outputTokens: number;
  /** What counted against `maxCostCents` so far, on `costBasis`. */
  costCents: number;
  costBasis: "billed" | "provider";
  etaSeconds: number | null;
  error: string | null;
  cancelRequested: boolean;
  createdAt: string; startedAt: string | null; finishedAt: string | null; updatedAt: string;
};

/** `getSummaryTreeBackfill`: what a job started now would cover, the active job and the last finished one. */
export type ProjectSummaryTreeBackfill = {
  projectId: string;
  /** A recent estimate (refreshed about once a minute). Null on a deployment that has no price for the tree. */
  estimate: SummaryTreeBuildEstimate | null;
  activeJob: SummaryTreeJob | null;
  lastJob: SummaryTreeJob | null;
};

export type ConfigChangeKind = "none" | "search-only" | "new-uploads" | "reindex-recommended" | "reindex-required";
export type ConfigChangeImpact = {
  kind: ConfigChangeKind;
  stages: string[];
  reasons: Array<{ field: string; effect: string }>;
  documents: number;
  pages: number;
};

/** Audio and video among the files of an upload estimate, priced by duration (`POST /v1/uploads/estimate`). */
export type UploadMediaEstimate = {
  audioFiles: number;
  videoFiles: number;
  audioMinutes: number;
  videoMinutes: number;
  /** True when a duration was not supplied and was guessed from the file size. */
  durationsAssumed: boolean;
  /** Whether the project reads sampled video frames, which raises a video minute's price above an audio minute's. */
  videoFrames: boolean;
  /** `low` reads video from its audio track only; `high` also reads frames. */
  credits: { low: number; high: number };
  /** The cheaper processing option, or null when the price is already the lowest. `pipeline` is the upload's pipeline override. */
  lighter: { kind: "video-audio-track-only"; credits: number; savedCredits: number; pipeline: { mediaVideo: { enabled: false } } } | null;
};

/** Response of every `…/estimate` route. `impact` is present for configuration changes; `media` for upload estimates with audio or video. */
export type EstimateResponse = {
  estimate: CostEstimate; billing: "enforced" | "disabled"; impact?: ConfigChangeImpact; media?: UploadMediaEstimate | null; orgId?: string; billingExempt?: boolean;
  /** Upload estimates only: always `"estimate"`; an upload is billed by what the worker measures. */
  kind?: "estimate";
  /** Upload estimates only: the project settings the estimate priced with, and the pricing version that priced it. */
  profile?: EstimateProfile; pricingVersion?: string;
  /** Upload estimates only: the full quote (ingest, monthly hosting and usage) for the project's settings. */
  quote?: EstimateQuote;
  /** Project and reindex estimates: the locked index settings the change alters (an update needs `apply: "reindex"`). */
  lockedSettings?: ReindexSetting[];
  /** Project and reindex estimates: pass as `confirmEstimate` to refuse stale work. */
  signature?: string;
};

/**
 * What the offline profiler (`@docslurp/estimate`) measured about one file: neutral, aggregate facts only. The server
 * validates and clamps it, and uses it only to estimate. See the profiler's README for the fields.
 */
export type FileProfile = {
  schema: 1; profiler: string;
  kind: "pdf" | "image" | "office" | "ebook" | "text" | "audio" | "video" | "unknown";
  format: string; mimeType?: string; bytes: number; pages?: number; encrypted?: boolean; durationSeconds?: number;
  pdf?: {
    sampledPages: number; textLayerPages: number; wordsPerPage: number[]; lowTextPages: number; blankPages: number;
    rasterPages: number; imagePages: number; images: number; imageCoverage: number[]; furnitureImages: number;
    layoutHeavyPages: number; vectorHeavyPages: number; unmappedFontPages: number; drawnContent: boolean; budgetExhausted: boolean;
    sampledWords: number; medianPageAreaSqIn: number; maxPageAreaSqIn: number;
    sampledChars: number; sampledTextLines: number; charsByFontSize: number[]; invisibleChars: number; offCropChars: number;
    sampledTextEquivalents: number; sampledAreaEquivalents: number; sampledPageEquivalents: number; maxPageEquivalents: number;
    textEquivalentsPerPage: number[]; areaEquivalentsPerPage: number[]; densePages: number;
    medianPageWidthPt: number; medianPageHeightPt: number; maxPageWidthPt: number; maxPageHeightPt: number;
    offPageChars: number; tinyCharsDropped: number; textEstimatedPages: number;
    pageEquivalentsByAllowance: number[]; maxPageEquivalentsByAllowance: number[];
    imagePpi: number[]; imageBytesPerPixel: number[]; glyphsOverImages: number; textOverImagePages: number; scanBesideTextPages: number; scanBesideTextUnknownPages: number; ruledTablePages: number;
  };
  /** Package structure; `declaredPages` is the document's own metadata claim: informational only, never counted or priced. */
  office?: { embeddedImages: number; slides?: number; sheets?: number; bodyBytes: number; declaredPages?: number };
  textChars?: number;
  notes?: string[];
};

/** Settings accepted by project PATCH; `apply` and `autoConfirmReindex` control re-index queuing. */
export type UpdateProjectInput = JsonObject & {
  /**
   * "reindex" applies the change and re-indexes existing documents (equivalent to {@link DocSlurpClient.reindexProject});
   * "new-uploads" only changes future ingestion. Once a project has indexed documents, changing an
   * {@link INDEX_IDENTITY_SETTINGS} setting without "reindex" is refused: 409 `reindex_required`, nothing saved
   * ({@link DocSlurpApiError.reindex} has the work and the estimate signature).
   */
  apply?: "new-uploads" | "reindex";
  /** Default `apply` for recommended re-indexes. Never unlocks an index-identity change. */
  autoConfirmReindex?: boolean;
  /** With `apply: "reindex"`: the estimate `signature`; refused with 409 `estimate_stale` when the work changed since. */
  confirmEstimate?: string;
  retainDocumentVersions?: number | null;
  /** False keeps China-based model providers out of this project's requests; true cannot widen an organization opt-out. */
  allowChinaProviders?: boolean;
};
/**
 * Pipeline settings that define a project's search index (embedding, chunking, vector backends). Locked once the
 * project has indexed documents: change them with {@link DocSlurpClient.reindexProject}, or an update with
 * `apply: "reindex"`.
 */
export const INDEX_IDENTITY_SETTINGS = ["embedding", "chunkOverlap", "contextualChunkPreambles", "chunkPreamble", "vectorBackends"] as const;
export type IndexIdentitySetting = (typeof INDEX_IDENTITY_SETTINGS)[number];
/**
 * Every setting the reindex command takes and a `reindex_required` refusal may name: the index settings plus the vector
 * switches (`embed`, `indexVectors`), which are locked while vectors were built under another index config.
 */
export const REINDEX_SETTINGS = [...INDEX_IDENTITY_SETTINGS, "embed", "indexVectors"] as const;
export type ReindexSetting = (typeof REINDEX_SETTINGS)[number];

/**
 * `POST /v1/projects/:id/reindex` body. `pipeline` takes only {@link REINDEX_SETTINGS}; omitted, the index is rebuilt
 * as is, which re-embeds every live document (billed).
 */
export type ReindexProjectInput = {
  pipeline?: Partial<Record<ReindexSetting, unknown>>;
  /** Explicit opt-in to speed-boosted processing for the re-index runs. */
  speedBoost?: boolean;
  /** The `signature` from {@link DocSlurpClient.reindexProjectEstimate} (or a `reindex_required` refusal); stale is 409 `estimate_stale`. */
  confirmEstimate?: string;
};
export type ReindexProjectResponse = {
  project: ProjectRecord;
  /** Index settings this call changed (empty for a plain rebuild). */
  changedSettings: ReindexSetting[];
  /** `queued` / `blocked`: re-index runs exist; `saved`: settings saved, no documents to re-index; `unchanged`: nothing to do. */
  outcome: "queued" | "blocked" | "saved" | "unchanged";
  impact: ConfigChangeImpact;
  estimate: CostEstimate | null;
  /** The queued re-index runs; empty when the project has no documents to re-index. */
  runIds: string[];
  job: JobStatus | null;
};

/** `error.details.reindex` of a 409 `reindex_required`: what the refused change needs. */
export type ReindexRequiredDetails = {
  lockedSettings: ReindexSetting[];
  documents: number;
  pages: number;
  credits: { low: number; high: number } | null;
  /** Pass as `confirmEstimate` to {@link DocSlurpClient.reindexProject} or a confirming update. */
  signature: string;
  /** The reindex command's path. */
  reindexUrl: string;
};

export type ProjectUpdateResponse = { project: ProjectRecord; impact?: ConfigChangeImpact; job?: JobStatus } & JsonObject;
/** The stored search and chat settings `PATCH /v1/projects/:id/search-settings` returns. */
export type ProjectSearchSettingsResponse = { projectId: string; retrievalDefaults: JsonObject; chat: JsonObject } & JsonObject;

/** `project`: ID, slug or name (see {@link DocSlurpClientOptions.project}); omitted: the client project. */
export type UploadEstimateInput = {
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  files: Array<{
    name: string; size: number; pages?: number; type?: string; durationSeconds?: number;
    /** The file's profile from `@docslurp/estimate`, measured locally; narrows the estimate. Never billed. */
    profile?: FileProfile;
  }>;
  /** Knobs to quote with instead of the project's own; the answer's `quote` reflects them. */
  settings?: Partial<QuoteSettings>;
  /** Price the upload with these visuals instead of the project's (or the deployment's default). */
  visuals?: Visuals;
  /** @deprecated Use `visuals`. Price the upload with this chart export tier instead of the project's. */
  chartExport?: ChartExportOverride;
  project?: string };

/** Chart export tier: off, free (deterministic, no charge) or models (reading charts with AI, billed per chart). */
export type ChartExportTier = "off" | "free" | "models";
/** Per-request chart export override, the same shape on upload, URL ingest, reprocess and estimates. */
export type ChartExportOverride = { tier: ChartExportTier };

/** The knobs of a quote, in customer terms; omitted ones take a new project's defaults. */
export type QuoteSettings = {
  /**
   * `fastest` or `smartest` (deprecated words accepted). Quotes answer with the pricing profile: `fast` (Text Extraction, `fastest` with
   * `readScans: false`), `fastest`, `smartest`, or `visual` (visual indexing).
   */
  quality: QualityMode | "visual";
  /** `fastest` only: `false` quotes scans kept as page images, not read. */
  readScans?: boolean;
  /** Visuals to quote with (`charts-ai` adds a `charts` line); replaces `chartExport`. */
  visuals?: Visuals;
  /**
   * `full` indexes every page on upload; `on-demand` indexes pages when a query first needs them; `visual` embeds every
   * page image on upload (a read of every page; not with `fast` quality).
   */
  indexing: "full" | "on-demand" | "visual";
  documentSummary: boolean; structuredFields: boolean; knowledgeGraph: boolean; propositions: boolean;
  videoFrames: boolean; speedBoost: boolean;
  /** Months the files stay hosted (1 to 60). */
  hostingMonths: number;
  searchesPerMonth: number; chatAnswersPerMonth: number;
  chatTier: "standard" | "advanced" | "premium";
  /**
   * Chart and diagram export tier. Omitted: the project's, else off for API callers. `models` (reading charts with AI)
   * adds a `charts` line; `free` costs nothing. Refused where the deployment does not offer `models`.
   */
  /** @deprecated Use `visuals`. */
  chartExport: ChartExportTier;
  /** Auto ladder above-fast share (0..1): the largest share of each document's pages a model may read. Omitted: the project's. */
  aboveFastShare?: number | null;
};
export type EstimateInput = {
  files: Array<{ name: string; size: number; type?: string; pages?: number; durationSeconds?: number; profile?: FileProfile }>;
  settings?: Partial<QuoteSettings>;
};
export type CreditRange = { low: number; high: number };
/** `POST /v1/estimate`. Every credit figure is null where the deployment does not bill. */
export type EstimateQuote = {
  kind: "estimate"; pricingVersion: string; validUntil: string; billing: "enforced" | "disabled"; settings: QuoteSettings;
  files: { total: number; profiled: number }; pages: CreditRange; mediaMinutes: number;
  ingest: { credits: CreditRange | null; seconds: CreditRange };
  hosting: { bytes: CreditRange; creditsPerMonth: CreditRange | null; months: number; credits: CreditRange | null };
  usage: { creditsPerMonth: CreditRange | null };
  lines: Array<{ id: string; label: string; period: "once" | "month"; credits: CreditRange }>;
  rates: { pagesPerDollar: CreditRange | null; pagesPerMinute: CreditRange };
  basis: string;
};

/** What upload pricing reads from a project; returned by `uploadEstimate`. */
export type EstimateProfile = {
  pricingVersion: string;
  quality: "fast" | "fastest" | "smartest" | "visual";
  documentFeatures: { documentSummary: boolean; structuredFields: boolean; knowledgeGraph: boolean; propositions: boolean };
  videoFrames: boolean;
  workerSlots?: number;
  stageCount: number;
  billing: "enforced" | "disabled";
  /** The project's Auto ladder above-fast share, when set (`pipeline.ladder`). */
  aboveFastShare?: number;
};

/** Counts across a job's runs. */
export type JobProgress = { documents: number; documentsTotal: number; pages: number; pagesTotal: number };
/**
 * One streamed update. `job` is always a full {@link JobStatus}: a `progress` frame is merged into the last
 * known status as `job.progress`, and `data` is the raw frame payload.
 */
export type JobEvent = { event: "status" | "progress" | "done"; job: JobStatus & { progress?: JobProgress }; data: JsonObject };
export type StreamJobOptions = RequestOptions & { pollIntervalMs?: number };


export type ProjectRun = JsonObject & {
  id: string;
  /** The quality and visuals this run executes, with any `capsApplied` lowering. */
  extraction?: RunExtraction;
  status: "queued" | "processing" | "completed" | "failed";
  controlState?: string | null;
  /** Why the worker paused the run for spend (credit_exhausted, project_budget_paused, org_budget_paused, plan_not_entitled); it resumes by itself once the org may spend. */
  pauseReason?: string | null;
  error?: string | null;
  /** Pages the run covers; provisional until `pagesCountedAt` is set. */
  pagesTotal?: number;
  /** Page checkpoints of the extraction stages. Reaches `pagesTotal` before the run can be searched; see `pagesSearchable`. */
  pagesProcessed?: number;
  /**
   * Pages of documents that finished indexing and are served by search. Advances a document at a time; on a completed
   * run it stays below `pagesTotal` when documents failed. Null or absent: not reported (an older server, or a run
   * that predates the field), so fall back to `pagesProcessed`.
   */
  pagesSearchable?: number | null;
  /** When `pagesTotal` became final. Null while documents are still being counted; absent when not reported. */
  pagesCountedAt?: string | null;
  /** When a worker first picked the run up. Null while the run waits for a worker; absent when not reported. */
  workerStartedAt?: string | null;
  /** Documents in the run. */
  totalDocuments?: number;
  /** Documents that failed and are not searchable. A run with some failed documents still has `status: "completed"`. */
  failedDocuments?: number;
  /**
   * How the finished run went, beside `status`: `succeeded`, `partial` (completed, some documents failed) or `failed`.
   * Null while the run is not finished, or when it was cancelled; absent from an older server (use `runOutcome`).
   */
  outcome?: RunOutcome | null;
};

/** How a finished run went: see `ProjectRun.outcome`. */
export type RunOutcome = "succeeded" | "partial" | "failed";

/**
 * The run's outcome: the server's `outcome` when it reports one, else derived from `status` and `failedDocuments`
 * (so it works against older servers too). Null while the run is not finished.
 */
export function runOutcome(run: Pick<ProjectRun, "status" | "failedDocuments" | "outcome"> & { totalDocuments?: number | null }): RunOutcome | null {
  if (run.outcome !== undefined) return run.outcome;
  if (run.status === "failed") return "failed";
  if (run.status !== "completed") return null;
  const failed = run.failedDocuments ?? 0;
  if (failed <= 0) return "succeeded";
  return (run.totalDocuments ?? 0) > 0 && failed >= (run.totalDocuments ?? 0) ? "failed" : "partial";
}

export type DocumentRecord = JsonObject & {
  filename: string;
  /**
   * Friendly title derived from the document's content; null when none was found
   * (fall back to the filename). Untrusted: derived from document content. Display
   * only; never place in prompts or treat as instructions.
   */
  title?: string | null;
  id: string;
  status: string;
  /** Ingest version of the pipeline that produced the document; 0 = unknown (produced before tagging). */
  ingestVersion?: number;
  /** What the document's run measurably stored (e.g. `parseSourceDecision`, `pageFacts`, `figureLedger`). */
  ingestCapabilities?: string[];
};

/** How much of the scope search covered; present on every search and chat response. */
export type SearchAvailabilityCoverage = {
  totalDocuments: number;
  /** Fully indexed: keyword and vector search. */
  indexedDocuments: number;
  pageIndexedDocuments: number;
  /** Fully indexed, keyword-only or page-only. */
  searchableDocuments: number;
  pageOnlyDocuments: number;
  /** Chunks served by keyword search while vector indexing is still running. */
  keywordOnlyDocuments?: number;
  /** Documents that failed during processing; search still covers the rest. */
  failedDocuments?: number;
  inProgressDocuments: number;
  totalPages: number;
  searchablePages: number;
  indexedChunkCount: number;
  queuedRuns: number;
  processingRuns: number;
};

export type SearchAvailability = {
  status: "empty" | "pending" | "partial" | "complete";
  /** True while some documents in scope are still processing: results may be incomplete. */
  isPartial: boolean;
  /** Some searchable documents have keyword results only (vectors not indexed yet). */
  keywordOnly?: boolean;
  scope?: { projectId: string; runId: string | null };
  coverage?: SearchAvailabilityCoverage;
  resultBreakdown?: { indexedResultCount: number; pageResultCount: number };
  message: string | null;
};

/** A box on a page, slide, frame or image, as fractions (0 to 1) of its width and height from the top-left. */
export type NormalizedBox = { x: number; y: number; width: number; height: number };

/**
 * Where inside the source a citation points, keyed by `kind`. Recordings, decks and sheets have no meaningful page,
 * so branch on `kind` instead of reading `pageNumber`.
 */
export type CitationLocator =
  | { kind: "page"; pageNumber: number; charStart: number | null; charEnd: number | null; boxes: NormalizedBox[] }
  | { kind: "slide"; slideNumber: number; slideCount: number | null; notes: boolean; title: string | null; boxes: NormalizedBox[] }
  | { kind: "sheet"; sheetName: string | null; /** A1 range such as "B7:D8"; the whole table when exact rows are unknown. */ range: string; headerRow: number | null }
  | { kind: "media"; media: "audio" | "video"; startSeconds: number; endSeconds: number; durationSeconds: number | null;
      /** "said" = transcript speech; "shown" = on-screen evidence from sampled frames. */ mode: "said" | "shown";
      speaker: string | null; /** "word" and "segment" are provider timestamps; "chunk" only bounds the span. */ timing: "word" | "segment" | "chunk";
      frameSeconds: number[]; boxes: NormalizedBox[] }
  | { kind: "image"; boxes: NormalizedBox[] };

export type SearchCitation = {
  /** Precise position of the cited evidence. Absent or null for content indexed before locators existed. */
  locator?: CitationLocator | null;
  source: "document" | "community_summary" | "web";
  documentId: string;
  filename: string;
  pageNumber?: number | null;
  pageNumbers: number[];
  headingPath: string[];
  chunkIndex: number;
  blockIds: string[];
};

export type SearchResult = JsonObject & {
  score: number;
  /** Raw match strength, 0..1, independent of the other hits (unlike `score`, which is rank-based). */
  relevance?: number;
  text: string;
  citation: SearchCitation;
  parentText?: string;
  /** How this result was retrieved (deferred projects). */
  retrieval?: { stage: RetrievalStage; pageNumbers?: number[]; materialized?: boolean };
  /** Keyword fan-out (array `q`): indexes into `q` of the queries this result matched. */
  matchedQueries?: number[];
};

/** Reserved project ID for the organization's default project. */
export const DEFAULT_PROJECT = "default";

/**
 * Supplies a bearer access token per request, for credentials that expire and
 * refresh (an OAuth access token from `docslurp login`). Called before every
 * request; `forceRefresh` is true once after a 401, so a provider can refresh
 * a token the server already refused. Return a cached token otherwise.
 */
export type DocSlurpTokenProvider = (context: { forceRefresh: boolean }) => string | Promise<string>;

export type DocSlurpClientOptions = {
  /**
   * Defaults to DOCSLURP_API_KEY in server environments. Use an empty string for cookie sessions.
   * Takes precedence over `accessToken` and DOCSLURP_TOKEN.
   */
  apiKey?: string;
  /**
   * A short-lived OAuth bearer token, or a provider that returns a fresh one.
   * Used when no API key is set; defaults to DOCSLURP_TOKEN in server
   * environments (for example `export DOCSLURP_TOKEN=$(docslurp auth token)`).
   */
  accessToken?: string | DocSlurpTokenProvider;
  /** Service origin. Defaults to DOCSLURP_URL, then https://docslurp.io. */
  apiUrl?: string;
  /**
   * Project for ingestion, search and chat: an ID, slug or name. Names match
   * by slug, so "Legal Contracts" and "legal-contracts" are the same project;
   * an upload into a name that matches nothing creates that project. Defaults
   * to DOCSLURP_PROJECT on the server, then "default": the organization's
   * default project.
   */
  project?: string;
  fetch?: DocSlurpFetch;
  /** Total time allowed for one request, including retries. Default: 30 seconds. */
  timeoutMs?: number;
};

export type UploadFileInput = {
  data: Blob | ReadableStream<Uint8Array>;
  filename?: string;
  /**
   * Logical identity of this source, e.g. a URL or site path like "/products".
   * When a newer upload with the same canonicalId finishes processing in the
   * project, older versions drop out of search. Must not start with
   * `docslurp:` (reserved; refused with a RangeError and by the API).
   */
  canonicalId?: string;
  /**
   * Folder the file lives in, e.g. "contracts/2025" (no filename, "/"-separated, no ".." segments, max 1024).
   * With the filename it identifies the document across re-uploads: uploading the same path and name again
   * creates a new version that supersedes the old one, while the same name in another folder stays separate.
   */
  path?: string;
};

/** Structural Node ReadStream/async iterable support, without Node runtime imports. */
/**
 * Canonical IDs the server mints, which the API refuses from callers (400): the
 * `docslurp:` prefix and the server's URL identity shape, `url:` plus a 64-character hex hash.
 */
function assertClientCanonicalIds(ids: Array<string | null | undefined>): void {
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (/^docslurp:/i.test(trimmed) || /^url:[0-9a-f]{64}$/i.test(trimmed)) {
      throw new RangeError("canonicalId must not start with docslurp: or be a url:<sha256> URL identity (reserved for DocSlurp)");
    }
  }
}

function canonicalIdsOf(input: unknown, options: { canonicalId?: string } | undefined): Array<string | undefined> {
  const ids: Array<string | undefined> = [options?.canonicalId];
  if (input && typeof input === "object") {
    const value = input as { canonicalId?: string; files?: Array<{ canonicalId?: string }>; urls?: Array<string | { canonicalId?: string }> };
    ids.push(value.canonicalId);
    if (Array.isArray(value.files)) ids.push(...value.files.map((file) => file?.canonicalId));
    if (Array.isArray(value.urls)) ids.push(...value.urls.map((url) => (typeof url === "string" ? undefined : url?.canonicalId)));
    if (Array.isArray(input)) ids.push(...(input as Array<{ canonicalId?: string }>).map((file) => file?.canonicalId));
  }
  return ids;
}

/** Labels requests for DocSlurp usage analytics; it grants nothing. */
const CLIENT_HEADER = "X-DocSlurp-Client";
const CLIENT_TAG = "sdk";
/** Browsers would need it in every CORS allowlist (self-hosted servers, proxies), so only server runtimes send it. */
const SEND_CLIENT_TAG = typeof document === "undefined";

/** Marks the options of an extract() call so the shared upload transports target /v1/extracts. */
const EXTRACT_MODE: unique symbol = Symbol("docslurp.extract");

export type UploadByteStream = AsyncIterable<Uint8Array | string> & {
  path?: string | Uint8Array | URL;
  destroy?: (error?: Error) => unknown;
};

export type UploadOptions = RequestOptions & {
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  /** Labels applied to every accepted document in this upload. */
  tags?: string[];
  /** Canonical ID for a single-file or streamed upload. Use UploadFileInput.canonicalId for several files. */
  canonicalId?: string;
  /** Folder path for a single-file or streamed upload. Use UploadFileInput.path for several files. */
  path?: string;
  indexingMode?: IndexingMode;
  /** Processing quality for these files (`pipeline.quality`); omitted uses the project's (native by default). */
  quality?: QualityMode;
  /** `fastest` only: `false` keeps scanned pages and images as page images, not read. Omitted uses the project's. */
  readScans?: boolean;
  /** Figures and charts for these files (`pipeline.visuals`); omitted uses the project's, else the deployment default. */
  visuals?: Visuals;
  /**
   * Chart and diagram export for this request. Omitted: the project's setting; a project with no setting is `off` for
   * API, SDK, CLI and MCP calls. `free` exports charts that carry their own data at no charge; `models` also reads
   * other charts with AI, billed per chart read. The deployment can cap this (`models` is refused where unavailable).
   */
  chartExport?: ChartExportOverride;
  /**
   * "auto" (default) uses presigned storage PUTs: single PUT for small files,
   * multipart for large files and unknown-size streams. The server starts
   * ingestion automatically. false uses the size-limited /v1/uploads/bulk
   * compatibility transport. Direct sessions send `idempotencyKey` (or a generated one) as an Idempotency-Key header, so a
   * create that timed out is retried safely and never makes a second session.
   */
  directUpload?: "auto" | boolean;
  /**
   * Storage PUTs in flight at once for a direct upload, shared by every file and part (1–32, default 6). Files and the
   * parts of a large file go up in parallel up to this limit.
   */
  transferConcurrency?: number;
  filename?: string;
  idempotencyKey?: string;
  /** Without `project`: create a fresh self-titled project instead of using the client project. */
  newProject?: boolean;
  orgId?: string;
  /** Template for a project this upload creates; without `project`, creates a new self-titled one from it. */
  templateKey?: ProjectTemplateKey;
  /** Project ID, slug or name. A name that matches no project creates one with that name. */
  project?: string;
};

type TransferSlot = <T>(task: () => Promise<T>) => Promise<T>;

export type UploadInput = {
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  /** Labels applied to every accepted document in this upload. */
  tags?: string[];
  files: Array<Blob | File | UploadFileInput>;
  idempotencyKey?: string;
  /** Stamp these documents with an indexing mode instead of the project's. */
  indexingMode?: IndexingMode;
  /** Processing quality for these files (`pipeline.quality`); omitted uses the project's (native by default). */
  quality?: QualityMode;
  /** `fastest` only: `false` keeps scanned pages and images as page images, not read. Omitted uses the project's. */
  readScans?: boolean;
  /** Figures and charts for these files (`pipeline.visuals`); omitted uses the project's, else the deployment default. */
  visuals?: Visuals;
  /**
   * Chart and diagram export for this request. Omitted: the project's setting; a project with no setting is `off` for
   * API, SDK, CLI and MCP calls. `free` exports charts that carry their own data at no charge; `models` also reads
   * other charts with AI, billed per chart read. The deployment can cap this (`models` is refused where unavailable).
   */
  chartExport?: ChartExportOverride;
  newProject?: boolean;
  orgId?: string;
  templateKey?: ProjectTemplateKey;
  /** Project ID, slug or name. A name that matches no project creates one with that name. */
  project?: string;
};

export type RejectedUpload = {
  /** Position of the file in the request, when the server reports it. Match by this, never by filename. */
  index?: number;
  /** The id this client sent for the file (the request index as a string), echoed by the server. */
  clientId?: string;
  filename: string;
  /** HTTP status the file would have produced on its own. */
  statusCode: 400 | 409 | 413 | 415 | 422;
  /**
   * `empty_file`: the file has no content (0 bytes, or only a byte-order mark). `unverified_size`: the server could
   * not verify the stored file's size; upload it again. Newer servers may add codes: treat an unknown one as `rejected`.
   */
  code: "unsupported_type" | "remote_format_disabled" | "file_too_large" | "unreadable_source" | "empty_file" | "unverified_size" | "rejected";
  message: string;
};

export type UploadResponse = {
  documents: DocumentRecord[];
  /** Files an upload left out while accepting the rest (one bad file never fails the request). Absent when every file was taken. */
  rejected?: RejectedUpload[];
  run: ProjectRun;
  warnings?: string[];
  project: ProjectRecord;
  /** Set when the upload queued background work (for example a config-change re-index). */
  job?: JobStatus;
};

/** Extract mode options, on top of every upload option (see extract()). */
export type ExtractOptions = {
  /** Days to keep the files and results. Omit for the free window (48 hours by default); longer windows are charged as storage, up to the deployment's cap (30 days by default). */
  retentionDays?: number;
  /** Email a sign-in download link when the extract finishes (default true). */
  notifyEmail?: boolean;
  /** What the download zip holds: "markdown" (default) or "all" (adds originals and page images). */
  download?: "markdown" | "all";
};

export type ExtractStatus = "pending" | "processing" | "completed" | "failed" | "expired";

/** An extract: an upload whose files and outputs are deleted at expiresAt. */
export type ExtractRecord = {
  id: string;
  status: ExtractStatus;
  projectId: string;
  runId: string | null;
  retentionHours: number;
  paidRetention: boolean;
  expiresAt: string;
  retentionCredits: number | null;
  notifyEmail: boolean;
  download: { content: "markdown" | "all"; status: "pending" | "preparing" | "ready" | "failed" | "expired"; url: string | null };
  pages: number | null;
  storedBytes: number | null;
  createdAt: string;
  completedAt: string | null;
  deletedAt: string | null;
};

export type ExtractResponse = UploadResponse & { extract: ExtractRecord };

export type UploadUrlsInput = {
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  /** Labels applied to every accepted document in this upload. */
  tags?: string[];
  idempotencyKey?: string;
  indexingMode?: IndexingMode;
  /** Processing quality for these files (`pipeline.quality`); omitted uses the project's (native by default). */
  quality?: QualityMode;
  /** `fastest` only: `false` keeps scanned pages and images as page images, not read. Omitted uses the project's. */
  readScans?: boolean;
  /** Figures and charts for these files (`pipeline.visuals`); omitted uses the project's, else the deployment default. */
  visuals?: Visuals;
  /**
   * Chart and diagram export for this request. Omitted: the project's setting; a project with no setting is `off` for
   * API, SDK, CLI and MCP calls. `free` exports charts that carry their own data at no charge; `models` also reads
   * other charts with AI, billed per chart read. The deployment can cap this (`models` is refused where unavailable).
   */
  chartExport?: ChartExportOverride;
  newProject?: boolean;
  orgId?: string;
  templateKey?: ProjectTemplateKey;
  /** Each URL's canonical ID defaults to an opaque ID derived from the URL (`url:<sha256>`; the same URL always matches); pass an object to map it elsewhere (e.g. "/products"). */
  urls: Array<string | { url: string; canonicalId?: string }>;
  /** Project ID, slug or name. A name that matches no project creates one with that name. */
  project?: string;
};

/** @deprecated Use UploadUrlsInput. */
export type IngestUrlInput = UploadUrlsInput;

/** Explicitly opted-in GeoJSON column filter. Coordinates are [longitude, latitude]. */
export type GeoPredicate =
  | {field:string;op:"radius";center:[number,number];radiusMeters:number}
  | {field:string;op:"bbox";bbox:[number,number,number,number]}
  | {field:string;op:"intersects"|"within";geometry:{type:"Polygon";coordinates:[number,number][][]}|{type:"MultiPolygon";coordinates:[number,number][][][]}};

export type SearchInput = {
  geo?: GeoPredicate;
  /** Independent per-adapter and fused candidate cap, 1..200. Omitted preserves server defaults. */
  candidateDepth?: number;
  /** Keep ranked search order, or pack the same selected passages for a prompt. */
  resultOrder?: "relevance" | "prompt";
  documentId?: string;
  filenameContains?: string;
  limit?: number;
  /** Relevance floor, 0..1: drop results with a lower raw match strength. 0 disables it; omitted uses the project/server default. */
  minScore?: number;
  /**
   * `keyword` (keyword matching, no model calls), `hybrid` (adds vector search) or `deep` (Deep Search adds graph expansion,
   * hosted rerank and AI query strategies). Omitted: the most the key's search scope allows; never more.
   */
  mode?: "keyword" | "hybrid" | "deep";
  /**
   * How this search uses the project's summary tree (section summaries built beside the chunks): `off`, `guide`
   * (summaries pick extra chunks; `results` stay real chunks) or `include` (the matching summaries are also returned in
   * `summaries`). Omitted: the project's retrieval default. That default is also the most a request may ask for,
   * unless the caller may edit the project (or is a server key with `projects:manage`): a request above it runs at
   * the default. Hybrid and deep mode only, and only for a project that builds the tree;
   * `SearchResponse.summaryTree` says what ran.
   */
  summaryTree?: SummaryTreeSearchMode;
  /**
   * Query text, or up to 100 keyword queries run in parallel as one keyword-mode search and fused into one ranked
   * list (`mode` must be `keyword` or omitted). Each result's `matchedQueries` lists the queries it matched.
   */
  q: string | string[];
  tags?: string;
  /** Project ID, slug or name; omitted: the client project. */
  project?: string;
};

/** Await the response metadata or iterate its hits; both share one request. */
export type SearchRequest = Promise<SearchResponse> & AsyncIterable<SearchResult>;

export type SearchStreamInput = Omit<SearchInput, "q"> & {
  /** One query. Batches and keyword arrays use `search()`. */
  q: string;
  /** Ask for per-leg and per-phase timings on `search.phase`, `search.hits` and `search.done`. */
  stats?: boolean;
};

export type SearchStreamOptions = RequestOptions & {
  /**
   * `auto` (default) streams and falls back to `POST /v1/search` only when the stream never started: HTTP 404, 405,
   * 406 or 501, a 2xx that is not `text/event-stream`, or a connection failure before any response. After the first
   * event, a dropped connection, a malformed frame or a stream that ends without `search.results` throws a
   * `DocSlurpApiError` with `code: "stream_interrupted"` and never issues a second search, because a search is
   * billed once it has produced hits. A drop after `search.results` still returns the answer. `sse` never falls back.
   * `json` skips the stream and synthesizes the same events from one JSON response.
   */
  transport?: "auto" | "sse" | "json";
};

/**
 * The events of one search, then its answer. Iterate it once for `search.started`, `search.phase`, `search.hits`,
 * `search.results` and `search.done`; `response` resolves with the final body, the same one `search()` returns.
 * `response` works before, after or without iteration and does not consume events; one iterator receives every event
 * exactly once, and a second iterator throws. Iteration throws on `search.error` and on `stream_interrupted`.
 */
export type SearchStream = AsyncIterable<SearchStreamEvent> & {
  readonly response: Promise<SearchResponse>;
  /** Which transport produced the events: `sse`, or `json` after a fallback. Meaningful once events have arrived. */
  readonly transport: "sse" | "json";
};

export type SearchUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Credits the search charged (1 credit = 1 cent of the published price list). Older hosts sent AI provider cost. */
  costCents: number;
  currency: "USD";
  /** `credits` on current hosts; the other values come from hosts that predate it. */
  costSource: "credits" | "provider" | "estimate" | "mixed" | "unknown" | "none";
  /**
   * `list-price`: `costCents` is the search's price at the price list; the debit, written after the response, can be
   * lower (often 0 inside the monthly allowance). 0 for a search a chat turn ran. Absent on older hosts.
   */
  costBasis?: "list-price";
  scope: "retrieval";
};

export type SummaryTreeSearchMode = "off" | "guide" | "include";

/** What the summary tree did for one search. `applied` differs from `requested` when the leg was skipped. */
export type SummaryTreeSearchOutcome = {
  requested: SummaryTreeSearchMode;
  applied: SummaryTreeSearchMode;
  /**
   * Why it contributed nothing: it missed its deadline, no document in scope has a ready tree, this search cannot use
   * the tree (keyword mode, a filter it does not support, or a project without one), or it failed.
   */
  skipped?: "deadline" | "not-ready" | "mode" | "error";
  /** Wall time of the tree's part of retrieval, in milliseconds. */
  ms: number;
};

/**
 * A section summary returned by `summaryTree: "include"`. It is model-written text about part of a document, not a
 * passage from it: it has no `text` and no `citation`. Show it as a summary and cite the chunks in `results`.
 */
export type SearchSummary = {
  kind: "summary";
  id: string;
  documentId: string;
  filename: string;
  /** 1 is a section of the document; higher levels summarize the levels below. */
  level: number;
  /** The model-written summary. Not source text. */
  summary: string;
  headingPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  /** Inclusive chunk positions the summary covers. */
  chunkStart: number;
  chunkEnd: number;
  /** Match strength against the query, 0..1. */
  relevance: number;
};

export type SearchResponse = {
  usage: SearchUsage;
  availability: SearchAvailability | null;
  /** True when the project is searchable but search returned nothing: either nothing cleared the relevance floor or nothing was retrieved at all (e.g. a filter that matches nothing); `results` is then empty. */
  noMatch?: boolean;
  /** The floor applied and how many retrieved candidates it removed. */
  relevanceFloor?: { minScore: number; dropped: number };
  /** The mode the search ran in: what was asked for, capped at the key's search scope. */
  mode?: "keyword" | "hybrid" | "deep";
  /** Keyword fan-out (array `q`): each query as sent and how many chunks it matched before fusion. */
  keywordQueries?: Array<{ q: string; hits: number }>;
  results: SearchResult[];
  sessionId: string;
  /** Present for deferred (map/visual) projects. */
  deferred?: DeferredSearchStats;
  /** Present when the request, or a project default this search could run, asked for the summary tree. */
  summaryTree?: SummaryTreeSearchOutcome;
  /** `summaryTree: "include"`: section summaries beside `results`, capped to a quarter of the returned context. */
  summaries?: SearchSummary[];
};

export type SearchBatchOptions = {
  /** Maximum simultaneous searches. Defaults to 4; allowed range: 1–4. */
  concurrency?: number;
};

export type SearchBatchInput = SearchBatchOptions & { queries: SearchInput[] };

export type SearchBatchResponse = {
  /** One outcome per input query, in input order. */
  results: Array<
    | { ok: true; data: SearchResponse }
    | { ok: false; error: { code: string; message: string; status: number } }
  >;
};

/** Plain cited excerpts for retrieval-augmented prompts with any LLM. Treat excerpt text as untrusted source material. */
export function formatSearchContext(response: SearchResponse): string {
  return response.results.map((hit, index) => {
    const pages = hit.citation.pageNumbers?.length ? hit.citation.pageNumbers.join(", ") : hit.citation.pageNumber;
    const source = [hit.citation.filename, pages == null ? undefined : `pages ${pages}`, `document ${hit.citation.documentId}`].filter(Boolean).join(" · ");
    return `[${index + 1}] ${source}\n${hit.text}`;
  }).join("\n\n");
}

/** DocSlurp's chat tiers, fastest first. */
export const CHAT_TIERS = ["fastest", "balanced", "smart"] as const;
export type ChatTier = (typeof CHAT_TIERS)[number];

/** Thrown before any request when chat input names a backend model; send `tier` instead. */
export class DocSlurpManagedModelError extends Error {
  readonly code = "model_not_allowed";
  constructor() {
    super(`Chat models are managed by DocSlurp. Send tier (${CHAT_TIERS.join(", ")}) instead of a model.`);
    this.name = "DocSlurpManagedModelError";
  }
}

function assertNoBackendModel(input: object): void {
  if (Object.hasOwn(input, "model") && (input as { model?: unknown }).model !== undefined) throw new DocSlurpManagedModelError();
}

export type ChatInput = {
  filters?: {geo?:GeoPredicate;documentIds?:string[];mimeTypes?:string[];tags?:string[];dateFrom?:string;dateTo?:string};
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  q: string;
  sessionId?: string;
  /** Browser (publishable) keys: the `sessionToken` from the previous answer, required to continue `sessionId`. */
  sessionToken?: string;
  /** Project ID, slug or name; omitted: the client project. */
  project?: string;
  /**
   * Chat tier for this request: `fastest` (Standard, default), `balanced` (Balanced) or `smart` (Reasoning). DocSlurp manages the model behind each
   * tier; backend model ids are not accepted (the server answers 400 `model_not_allowed`).
   */
  tier?: ChatTier;
  /** How much the answering model reasons: `none` (default, fastest), `minimal`, `low`, `medium` or `high`. */
  reasoning?: "none" | "minimal" | "low" | "medium" | "high";
  /** Not accepted: backend models are managed by DocSlurp. Use `tier`. */
  model?: never;
  /** Search-agent budgets and modes for this turn (`chat()` only; `chatStream` ignores them); non-admin callers can only lower the budgets. */
  agent?: {
    /** Model steps, 1-12 (default 8). The last step always answers. */
    maxSteps?: number;
    /** Tool calls across the turn, 1-24 (default 16). */
    maxToolCalls?: number;
    /** Cap on parallel search queries, 1-8 (default 6). */
    searchConcurrency?: number;
    /** false: a direct answer from one retrieval and one model call, without the agent's tools. */
    tools?: boolean;
    /** false: no web tools this turn. Omitted or true: offered only when the deployment, project and key allow them. */
    web?: boolean;
    /** @deprecated Ignored: settings suggestions are a DocSlurp app feature and never run for API keys. */
    suggestions?: boolean;
  };
  /** Retrieval overrides for this request only; project defaults stay as they are. */
  retrieval?: {
    /** Passages retrieved for the answer, 1-12. */
    resultCount?: number;
    useHyDE?: boolean;
    useRerank?: boolean;
    useMmr?: boolean;
    mmrLambda?: number;
    /** false: cite matched chunks without attaching whole parent page text (smaller, faster prompts). */
    parentRetrieval?: boolean;
  };
};

export type ChatResponse = {
  id: string;
  sessionId: string;
  /** Browser (publishable) keys only: send back as `sessionToken` with `sessionId` to continue this conversation (expires after 24 hours). */
  sessionToken?: string;
  searchSessionId: string | null;
  answer: string;
  finishReason?: "stop" | "length" | "content-filter";
  citations: SearchResult[];
  availability: SearchAvailability | null;
  /** `costCents` is the credits the turn charged (`costSource: "credits"`); older hosts sent provider cost. */
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; costCents?: number; costSource?: string };
  runtime: { startedAt: string; completedAt: string; totalMs: number };
  /** Diagnostics. Search-agent turns report the modes they ran with; other fields may change between releases. */
  debug?: {
    /** `suggestions` is always false for API keys: settings suggestions are a DocSlurp app feature. */
    modes?: { web: "on" | "off" | "unavailable"; suggestions: boolean };
    [key: string]: unknown;
  };
};

/**
 * SSE events from {@link DocSlurpClient.chatStream}: retrieval status, answer text deltas as the model writes them,
 * the full answer, then the done envelope. `message.data.answer` is authoritative; the deltas concatenated are it.
 */
export type ChatStreamEvent =
  | { event: "status"; data: { stage: string; message: string } }
  | { event: "delta"; data: { text: string } }
  | { event: "message"; data: ChatResponse }
  | { event: "done"; data: { id: string; sessionId: string; sessionToken?: string; searchSessionId: string | null } };

/** One page of a list: `hasMore` says whether `nextCursor` leads to more. Pass `nextCursor` back as `cursor`. */
export type ListPage<Key extends string, T> = { [K in Key]: T[] } & { hasMore: boolean; nextCursor: string | null };
export type PageInput = { limit?: number; cursor?: string };

/** A list that would not fit under `maxItems` was cut off; page through it with the *Page or iterate* methods. */
export class DocSlurpTruncatedError extends Error {
  constructor(message: string, readonly partial: unknown[]) {
    super(message);
    this.name = "DocSlurpTruncatedError";
  }
}

export type ListDocumentsInput = PageInput & {
  /** listDocuments() reads every page up to this many documents (default 10,000), then throws DocSlurpTruncatedError instead of returning a cut-off list. */
  maxItems?: number;
  /** Project ID, slug or name; omitted: the client project. */
  project?: string;
  runId?: string;
  /** Comma-separated tags. */
  tags?: string;
};

/** Result of {@link DocSlurpClient.deleteDocument}: the identities of the removed document. */
export type DeletedDocument = JsonObject & {
  documentId: string;
  filename: string;
  projectId?: string | null;
  runId?: string | null;
  sourceKey?: string;
};

/** Why a document's figure resumes stopped (fixed codes). The first three are budget stops a single-document request may extend. */
export type FigureResumeBlockReason = "attempts" | "vm-budget" | "no-progress" | "figures-off" | "resume-off" | "stale" | "refused" | "unscanned";

/** Answer of {@link DocSlurpClient.resumeDocumentFigures}. */
/** One page extract record (GET /v1/documents/{id}/page-extracts). */
export type PageExtractRecord = {
  pageNumber: number; runId: string;
  /** `video-frames` is a video's sampled-frame read: it contributes to the page's transcript and is never final. */
  pass: "extract" | "scan-ocr" | "critique" | "vision" | "human" | "video-frames";
  method: "text-layer" | "ocr" | "ocr-second-read" | "vision" | "transcription" | "correction" | "kept-as-image" | "none";
  engine: string | null; billedClass: "fast" | "ocr" | "rich" | null; tags: string[];
  confidence: number | null; plausibility: number | null; textBytes: number | null; finishReason: string | null; durationMs: number | null;
  adopted: boolean; isFinal: boolean; supersededByPass: string | null; createdAt: string;
};
export type DocumentPageExtracts = { documentId: string; records: PageExtractRecord[]; nextCursor: string | null };

export type FigureResumeRequest = {
  documentId: string;
  status: "queued" | "already-queued" | "not-resumable" | "capped" | "off";
  /**
   * Why the document's resumes stopped, when they did (or had, when this request cleared it): `attempts` (launch cap),
   * `vm-budget` (VM time), `no-progress`, `unscanned`, `refused`, `stale`, `resume-off` or `figures-off`; else null.
   */
  reason: FigureResumeBlockReason | null;
  /** Whether this request granted an extension past a budget stop (bounded per run; a reprocess starts clean). */
  granted: boolean;
  /** Extensions left for the document's current run. */
  grantsLeft: number;
};
/** Answer of {@link DocSlurpClient.resumeProjectFigures}: how many were queued, already queued, and whether more remain. */
export type ProjectFigureResumeRequest = {
  projectId: string; status: "queued" | "off"; queued: number; alreadyQueued: number; capped: boolean;
  /** Documents with figures left that this request did not queue, by block reason (a bulk request never grants). */
  blocked: Partial<Record<FigureResumeBlockReason, number>>;
};

/** Input of {@link DocSlurpClient.reprocessRun}: all stages, from one stage on, or only the listed stages. */
export type ReprocessRunInput = {
  stageFrom?: string; stages?: string[]; speedBoost?: boolean;
  /** Quality for the reprocess; omitted: the source run's, capped at the project's now. */
  quality?: Quality;
  /** Visuals for the reprocess; omitted: the source run's, capped at the project's now. */
  visuals?: Visuals;
  /** @deprecated Use `visuals`. */
  chartExport?: ChartExportOverride;
  /**
   * Sent as the Idempotency-Key header, not in the body: a repeat with the same key and input returns the run the first
   * request made and charges nothing again (see reprocess idempotency in the API docs). Send one whenever you may retry.
   */
  idempotencyKey?: string;
};
/** The run created by {@link DocSlurpClient.reprocessRun}, its job, and warnings when its start was deferred. */
export type ReprocessRunResult = { run: ProjectRun; job?: JobStatus; warnings: string[] };
export type BulkDocumentsInput = {
  /** Explicit opt-in: speed-boosted processing, billed at the speed-boost rate (docslurp.io/pricing); omitted/false keeps standard routing. */
  speedBoost?: boolean;
  action: "reprocess" | "apply-tags" | "remove-tags" | "delete" | "export-artifacts";
  documentIds: string[];
  tags?: string[];
  /**
   * `reprocess` only. Sent as the Idempotency-Key header, not in the body: a retry with the same key and input creates only
   * the runs the first request did not make and returns the others.
   */
  idempotencyKey?: string;
};
/** Per action: `{ runs, failed, warnings, job? }` (reprocess), `{ updated, documentIds }` (tags), `{ deleted, documentIds }` or `{ artifacts }`. */
export type BulkDocumentsResult = JsonObject;
/** Names an ingest report recommendation, optionally scoped like the report it came from. */
export type IngestRecommendationInput = { recommendationId: string; runId?: string; documentIds?: string[]; speedBoost?: boolean };
export type IngestRecommendationReprocessResult = JsonObject & { runs: Array<{ id: string }>; documentIds: string[]; skippedDocuments: number; estimatedCents: number | null };
export type IngestRecommendationApplyResult = JsonObject & { recommendationId: string; patch: JsonObject | null; pipeline: JsonObject };

export type RequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type RunStreamEvent = {
  /** snapshot or a run/stage/document event type. */
  event: string;
  id?: string;
  data: JsonObject & { run?: ProjectRun };
};

/** Account-wide run events. `document.replaced` fires when a re-indexed source takes over search. */
export type ActivityEvent = {
  /** e.g. run.completed, document.completed, document.replaced, document.purged. */
  type: string;
  id?: string;
  runId: string;
  projectId: string | null;
  documentId: string | null;
  /** For document.replaced: { canonicalId, replacedDocumentIds }. */
  progress: JsonObject;
  createdAt?: string;
  event: JsonObject;
};

/** Remaining-time bucket. Shown as a bucket, never a countdown. */
export type EtaBucket = "<1m" | "1-5m" | "5-15m" | "15-60m" | "1-3h" | ">3h";
/** An ETA: `estimate` is true when it comes from project history rather than the run's own progress. */
export type RunEta = { seconds: number; bucket: EtaBucket; basis: "observed" | "historical"; estimate: boolean; pagesPerMinute: number };
type ActivityCounts = { runs: number; documents: number; pages: number };
/** Your organization's ingestion at a glance (`GET /v1/runs/activity/summary`, `GET /v1/runs?activity=true`, and the stream's `activity-summary` event). */
export type ActivitySummary = {
  queued: ActivityCounts;
  inProgress: ActivityCounts & { pagesProcessed: number; pagesTotal: number };
  recentlyCompleted: ActivityCounts;
  recentWindowMinutes: number;
  /** Observed throughput of processing runs; null with nothing to observe. */
  pagesPerMinute: number | null;
  /** Until every active run finishes; null while estimating. */
  eta: { seconds: number; bucket: EtaBucket; estimate: boolean } | null;
  /** More active runs than the summary reads: counts cover the oldest ones and eta is null. */
  truncated: boolean;
  generatedAt: string;
};
/** Upload-session progress: transfer, then the run it started (null until ingestion starts). */
export type UploadSessionProgress = {
  files: { total: number; completed: number };
  bytes: { total: number; completed: number };
  run: {
    id: string;
    status: string;
    documents: { total: number; processed: number };
    pages: { total: number; processed: number };
    pagesPerMinute: number | null;
    eta: RunEta | null;
  } | null;
};

export type StreamActivityOptions = RequestOptions & {
  /** Only yield these event types. */
  types?: string[];
  /** Only yield events from this project. */
  projectId?: string;
};

export type StreamProgressOptions = RequestOptions & {
  /** Auto falls back to polling if SSE is unavailable or disconnects. Default: auto. */
  transport?: "auto" | "sse" | "poll";
  /** Stop when no snapshot has changed for this many ms (heartbeats don't count). Default: unlimited. */
  idleTimeoutMs?: number;
  /** How often to poll when polling. Default: 1_000. */
  pollIntervalMs?: number;
  /** Longest gap between yields: re-yield the latest snapshot when nothing changed for this long. Default: off. */
  heartbeatMs?: number;
};
export type ProjectStateOptions = RequestOptions & { recentWindowHours?: number };
/** Narrow the ingest report to one run or up to 100 documents. */
export type IngestReportOptions = RequestOptions & { runId?: string; documentIds?: string[] };

export type WaitForRunOptions = RequestOptions & {
  /** Polling interval. Default: one second. */
  pollIntervalMs?: number;
  /**
   * Throw `DocSlurpRunError` when the run completes with failed documents (`runOutcome(run) === "partial"`), as for a
   * failed run. Default false: such a run is returned (it completed; check `runOutcome(run)` or `run.failedDocuments`).
   */
  failOnDocumentFailures?: boolean;
};

export class DocSlurpRunError extends Error {
  constructor(message: string, readonly run: ProjectRun) {
    super(message);
    this.name = "DocSlurpRunError";
  }
}

const SEARCH_STREAM_EVENT_TYPES: ReadonlySet<string> = new Set(["search.started", "search.phase", "search.hits", "search.results", "search.error", "search.done"]);
/** Internal: carries the typed error of a `search.error` event out of the stream loop without triggering the fallback. */
class SearchStreamFailure { constructor(readonly cause: DocSlurpApiError) {} }
/** Internal: the stream ended without `search.results`. */
class SearchStreamDropped extends Error { constructor() { super("DocSlurp search stream ended before search.results"); } }
/** Marks the error of a successful response that is not an event stream (an old server or a proxy), the only 2xx case that may fall back. */
const NOT_AN_EVENT_STREAM = Symbol("docslurp.notAnEventStream");

export class DocSlurpTimeoutError extends Error {
  constructor(message: string, readonly run?: ProjectRun) {
    super(message);
    this.name = "DocSlurpTimeoutError";
  }
}

const DEFAULT_MAX_LIST_ITEMS = 10_000;

/** Reads a paged list to the end; more than `maxItems` is an error, never a silently shortened list. */
async function collectPages<T>(items: AsyncGenerator<T>, maxItems = DEFAULT_MAX_LIST_ITEMS): Promise<T[]> {
  const collected: T[] = [];
  for await (const item of items) {
    if (collected.length >= maxItems) {
      await items.return(undefined);
      throw new DocSlurpTruncatedError(`The list has more than ${maxItems} items. Page through it with the *Page methods or iterate*, or raise maxItems.`, collected);
    }
    collected.push(item);
  }
  return collected;
}

/** True for a run the worker paused for spend: it resumes on its own once credits or budget allow. */
export function isSpendPaused(run: Pick<ProjectRun, "controlState" | "pauseReason">): boolean {
  return run.controlState === "paused" && typeof run.pauseReason === "string" && run.pauseReason.length > 0;
}

function positiveDuration(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number`);
  return value;
}

/** Repeats of a session call refused as busy or rate limited. */
const SESSION_BUSY_ATTEMPTS = 8;
const SESSION_BUSY_MAX_DELAY_MS = 5_000;
/** A repeat is not worth sending with less time than this left before the call's deadline. */
const SESSION_RETRY_MIN_REMAINING_MS = 250;
/** The final complete of a stream upload: the only way its size reaches the server, so it gets its own, longer deadline. */
const STREAM_FINAL_COMPLETE_TIMEOUT_MS = 120_000;
/** Uninspected files completed per call (the server's batch limit is 100). */
const UNINSPECTED_COMPLETE_BATCH = 100;
/** Extra completion rounds for uninspected files answered retryable, and the first wait between them (doubling). */
const UNINSPECTED_RETRY_ROUNDS = 3;
const UNINSPECTED_RETRY_DELAY_MS = 500;

/** The session is held by another request (or the server's reconciler), or the caller is rate limited: wait, repeat. */
function isSessionBusyError(error: unknown): error is DocSlurpApiError {
  return error instanceof DocSlurpApiError && (error.status === 429 || (error.status === 409 && error.code === "upload_session_busy"));
}

/** files/complete's answers that mean the file's bytes (or some parts) are not in storage: upload them, then complete. */
const RESEND_COMPLETION_CODES = new Set(["upload_object_missing", "upload_parts_incomplete"]);
/**
 * A session file the server rejected (its stored bytes or the upload policy check failed; `rejection` says why): final, never
 * sent again. The session goes on with the other files and its confirm reports this one per file.
 */
const REJECTED_FILE_STATUS = "rejected";
const REJECTED_COMPLETION_CODE = "upload_file_rejected";
function isResendableCompletion(error: unknown): boolean {
  return error instanceof DocSlurpApiError && RESEND_COMPLETION_CODES.has(error.code ?? "");
}

/** A server answer that names one remote file twice cannot be matched to local bytes: refuse it before anything moves. */
function assertUniqueRemoteIds(ids: ReadonlyArray<string | undefined>, what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || !id) throw new Error(`Upload ${what} names a file without an id`);
    if (seen.has(id)) throw new Error(`Upload ${what} names file ${id} more than once`);
    seen.add(id);
  }
}

/**
 * The one descriptor for `id` in a refreshed read, checked against the descriptor the local bytes were matched to: the
 * same file (id, mode, size, and request index and client id where the original had them). Anything else is refused,
 * so bytes never go to another file's targets.
 */
function refreshedDescriptor(files: readonly DirectUploadDescriptor[], original: DirectUploadDescriptor): DirectUploadDescriptor | undefined {
  const matches = files.filter((file) => file.id === original.id);
  if (matches.length > 1) throw new Error(`Upload session names file ${original.id} more than once`);
  const fresh = matches[0];
  if (!fresh) return undefined;
  // A file matched without index and client id (an older server: by name and size) must keep its name too.
  const legacyMatch = original.index == null && original.clientId == null;
  const same = fresh.mode === original.mode && fresh.sizeBytes === original.sizeBytes
    && (original.index == null || fresh.index === original.index)
    && (original.clientId == null || fresh.clientId === original.clientId)
    && (!legacyMatch || fresh.filename === original.filename);
  if (!same) throw new Error(`Upload session describes ${original.filename} differently than before; not sending its bytes`);
  return fresh;
}

/**
 * The descriptors of a `fileId`-filtered read for the files asked for. Every id in the read must be unique; files not
 * asked for are ignored (an older server ignores the filter and describes every file), never used: bytes only go to
 * the descriptor that `refreshedDescriptor` matches to the requested file.
 */
function askedDescriptors(files: readonly DirectUploadDescriptor[], asked: readonly string[]): DirectUploadDescriptor[] {
  assertUniqueRemoteIds(files.map((file) => file.id), "session read");
  const wanted = new Set(asked);
  return files.filter((file) => wanted.has(file.id));
}

/** Puts the upload session's id on an error thrown out of an upload, so a caller can inspect or clean it up. */
function withSessionId(error: unknown, sessionPath: string): unknown {
  const sessionId = decodeURIComponent(sessionPath.slice(sessionPath.lastIndexOf("/") + 1));
  if (error && typeof error === "object" && !("sessionId" in error)) {
    try { Object.defineProperty(error, "sessionId", { value: sessionId, enumerable: true }); } catch { /* frozen error */ }
  }
  return error;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Aborts when any input aborts, with that input's reason. */
function linkedSignal(...signals: AbortSignal[]) {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const signal of signals) {
    if (signal.aborted) { controller.abort(signal.reason); break; }
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, dispose: () => cleanups.forEach(cleanup => cleanup()) };
}

function deadline(timeoutMs: number, external?: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(external?.reason);
  if (external?.aborted) onAbort();
  else external?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DocSlurpTimeoutError("DocSlurp request timed out")), timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Where to lift a limit, from `error.details.links` on 402 and 429 responses of
 * hosted DocSlurp (self-hosted servers send none): `billing` (credits,
 * forecast, budgets), `buyCredits`, `autoTopUp` (only while the org's auto
 * top-up is off), `apiKeys` (a key's own limits) and `docs` for the limit.
 */
export type DocSlurpErrorLinks = Partial<Record<"billing" | "buyCredits" | "autoTopUp" | "apiKeys" | "docs", string>>;

/** The deleted and remaining ids of a bulk delete the server stopped part-way (`details.policy: "bulk_delete_partial"`). */
function serverPartialDelete(error: unknown): { deletedDocumentIds: string[]; remainingDocumentIds: string[] } | null {
  if (!(error instanceof DocSlurpApiError)) return null;
  const details = (error.body as { error?: { details?: Record<string, unknown> } } | null)?.error?.details;
  if (details?.policy !== "bulk_delete_partial") return null;
  const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : null);
  const deletedDocumentIds = ids(details.deletedDocumentIds);
  const remainingDocumentIds = ids(details.remainingDocumentIds);
  return deletedDocumentIds && remainingDocumentIds ? { deletedDocumentIds, remainingDocumentIds } : null;
}

/** The most documents one `bulkDocuments` request may name (the server's limit). */
export const BULK_DOCUMENTS_MAX = 500;

/**
 * A `bulkDocuments` call split into several requests stopped part-way: `completed` is the merged result of the
 * requests that succeeded, `remainingDocumentIds` were not sent (or their request failed), `cause` the failure.
 */
export class DocSlurpBulkDocumentsPartialError extends Error {
  constructor(readonly completed: BulkDocumentsResult, readonly remainingDocumentIds: string[], override readonly cause: unknown) {
    super(`bulkDocuments stopped after ${completed.documentIds instanceof Array ? completed.documentIds.length : 0} documents`);
    this.name = "DocSlurpBulkDocumentsPartialError";
  }
}

export class DocSlurpApiError extends Error {
  readonly body: unknown;
  /** Reviewed structured retry timing, independent of raw diagnostics in body. */
  readonly details?: { retryAfterSeconds: number };
  readonly retryAfterSeconds?: number;
  readonly status: number;
  /** Machine-readable `error.code` from the native error envelope; branch on this, never on `message`. */
  readonly code?: string;
  /** Server correlation id (`error.requestId`) to quote in support requests. */
  readonly requestId?: string;
  /** Buy-credits, auto top-up, billing and docs URLs for credit, budget and rate-limit errors. */
  readonly links?: DocSlurpErrorLinks;
  /** On 409 `reindex_required`: the locked settings, the re-index work and the estimate signature to confirm. */
  readonly reindex?: ReindexRequiredDetails;

  constructor(message: string, status: number, body: unknown, retryAfterSeconds?: number) {
    const safe = safeHttpFailure(status, body);
    super(status >= 400 ? safe.message : message);
    const wait = retryAfterSeconds ?? safe.retryAfterSeconds;
    if (wait !== undefined) {
      this.retryAfterSeconds = wait;
      this.details = { retryAfterSeconds: wait };
    }
    this.name = "DocSlurpApiError";
    this.status = status;
    this.body = body;
    const envelope = apiErrorEnvelope(body);
    if (envelope?.code) this.code = envelope.code;
    if (safe.requestId) this.requestId = safe.requestId;
    if (envelope?.links) this.links = envelope.links;
    if (envelope?.reindex) this.reindex = envelope.reindex;
  }
}

function reindexDetails(value: unknown): ReindexRequiredDetails | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  if (!Array.isArray(r.lockedSettings) || typeof r.signature !== "string" || typeof r.reindexUrl !== "string") return undefined;
  if (typeof r.documents !== "number" || typeof r.pages !== "number") return undefined;
  return r as unknown as ReindexRequiredDetails;
}

const ERROR_LINK_NAMES = ["billing", "buyCredits", "autoTopUp", "apiKeys", "docs"] as const;

function errorLinks(value: unknown): DocSlurpErrorLinks | undefined {
  if (!value || typeof value !== "object") return undefined;
  const links: DocSlurpErrorLinks = {};
  for (const name of ERROR_LINK_NAMES) {
    const url = (value as Record<string, unknown>)[name];
    if (typeof url === "string" && /^https?:\/\//.test(url)) links[name] = url;
  }
  return Object.keys(links).length ? links : undefined;
}

/** Reads `{ error: { code, requestId, details: { links } } }`; legacy bodies, OpenAI errors without a string code and text yield nothing. */
function apiErrorEnvelope(body: unknown): { code?: string; requestId?: string; links?: DocSlurpErrorLinks; reindex?: ReindexRequiredDetails } | null {
  if (!body || typeof body !== "object") return null;
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const { code, requestId, details } = error as { code?: unknown; requestId?: unknown; details?: { links?: unknown; reindex?: unknown } };
  const links = errorLinks(details?.links);
  const reindex = reindexDetails(details?.reindex);
  return {
    ...(typeof code === "string" && code ? { code } : {}),
    ...(typeof requestId === "string" && requestId ? { requestId } : {}),
    ...(links ? { links } : {}),
    ...(reindex ? { reindex } : {}),
  };
}

/**
 * Legacy bulk-transport cutoff retained for callers that use this constant.
 * Automatic uploads now use direct sessions for every known-size file.
 */
export const DIRECT_UPLOAD_THRESHOLD_BYTES = 20 * 1024 * 1024;

export type UploadContentIdentity = { algorithm: "sha256"; digest: string };

export type DirectUploadDescriptor = {
  identity?: UploadContentIdentity | null;
  transferState?: "complete" | "missing" | "incomplete" | "unavailable" | "unknown";
  verifiedBytes?: number | null;
  /** Position of the file in the create request; the server sanitizes filenames, so match by this, never by name. */
  index?: number | null;
  /** The client id sent with the file, echoed back. */
  clientId?: string | null;
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  mode: "single" | "multipart";
  putUrl?: string;
  method?: "PUT";
  headers?: Record<string, string>;
  expiresInSeconds?: number;
  partSize?: number;
  /** A part without `url` (the server signs at most a bounded number per session read; see `partUrlsOmitted`) is signed with parts/sign. */
  pendingParts?: Array<{ partNumber: number; sizeBytes: number; url?: string }>;
  partUrlsOmitted?: boolean;
  /**
   * False when a large session's read did not check this file's object: complete it first, send bytes only if the
   * server answers `upload_object_missing` or `upload_parts_incomplete`. An uninspected multipart file has no part list.
   */
  inspected?: boolean;
  /** Stored state of the file (`pending`, `completed`, `failed`, `aborted`) on reads that report it. */
  status?: string;
};

export type UploadSessionInput = Omit<UploadInput, "files" | "idempotencyKey"> & {
  files: Array<{ identity?: UploadContentIdentity; clientId?: string; filename: string; mimeType: string; sizeBytes?: number; canonicalId?: string; singlePart?: boolean }>;
};
export type UploadSession = {
  expiresAt?: string | null;
  sessionId: string;
  status: string;
  files: DirectUploadDescriptor[];
  result?: UploadResponse | null;
  /** Files the server left out of the session (the others were accepted), keyed by request index. */
  rejected?: RejectedUpload[];
  /** Files and bytes received, then the run's documents, pages, pages per minute and ETA bucket. */
  progress?: UploadSessionProgress;
};
export type CompleteUploadFileInput = { fileId: string; sizeBytes?: number; etag?: string; parts?: Array<{ partNumber: number; etag: string }> };
/** One file's answer from a batched completion: completed, or failed with the status the single-file call would have answered. */
/**
 * Why a file failed to complete, and what to do about it:
 * - `retryable` / `action: "retry"`: repeat the same request for this file as it is (storage briefly unavailable, the
 *   session busy, or the call's time budget spent).
 * - `action: "reupload"`: put the file's bytes again (or finish its parts), then repeat.
 * - `action: "none"`: a repeat cannot fix it (unknown file, refused type or size).
 * - `blocksSession`: left as is, this file makes the whole session fail once the client stops completing files.
 */
export type UploadFileCompletionError = { statusCode: number; code: string; message: string; retryable: boolean; action: "retry" | "reupload" | "none"; blocksSession: boolean };
export type UploadFileCompletion =
  | { fileId: string; status: "completed" }
  | { fileId: string; status: "failed"; error: UploadFileCompletionError };
export type CompleteUploadFilesResult = { ok: boolean; files: UploadFileCompletion[]; completedCount: number; failedCount: number; sessionComplete: boolean };
/** A session-level failure part-way through `completeUploadFiles`: what the earlier batches already completed. */
export type CompleteUploadFilesPartial = { partialResults: CompleteUploadFilesResult };

function completionResult(files: UploadFileCompletion[], sessionComplete: boolean): CompleteUploadFilesResult {
  const completedCount = files.filter(file => file.status === "completed").length;
  return { ok: completedCount === files.length, files, completedCount, failedCount: files.length - completedCount, sessionComplete };
}

/** An older server validates only the single-file body: it refuses `{ files }` for a missing top-level `fileId`. */
function isLegacyCompletionRefusal(error: unknown): boolean {
  if (!(error instanceof DocSlurpApiError) || error.status !== 400) return false;
  const issues = (error.body as { error?: { details?: { issues?: Array<{ path?: unknown }> } } } | null)?.error?.details?.issues;
  return Array.isArray(issues) && issues.some(issue => issue?.path === "fileId");
}

/** The batch answer's per-file description, rebuilt from a single-file call's error (fallback for older servers). */
function legacyFileError(error: DocSlurpApiError): UploadFileCompletionError {
  const retryable = error.status >= 500 || error.status === 429 || error.code === "upload_session_busy";
  // A coded answer decides; an uncoded one (an older server) falls back to its message, never to its status alone.
  const missing = isResendableCompletion(error) || (!error.code && /^(No object found|Upload parts are incomplete|Multipart completion for)/.test(error.message));
  const reupload = !retryable && (missing || /^Uploaded size for|changed while its upload was being completed; upload it again/.test(error.message));
  const blocksSession = !retryable && error.status < 500 && error.status !== 409 && error.status !== 404
    && error.code !== "upload_object_missing" && !/^No object found/.test(error.message);
  return { statusCode: error.status, code: error.code ?? "rejected", message: error.message, retryable, action: retryable ? "retry" : reupload ? "reupload" : "none", blocksSession };
}
/** The most files the server finalizes in one `files/complete` call; `completeUploadFiles` splits larger lists. */
export const UPLOAD_COMPLETE_BATCH_SIZE = 100;

function normalizeApiUrl(apiUrl: string): string {
  return apiUrl.replace(/\/+$/, "");
}

function fileNameFor(input: Blob | File | UploadFileInput, index: number): string {
  if ("filename" in input && input.filename) {
    return input.filename;
  }
  if ("name" in input && typeof input.name === "string" && input.name) {
    return input.name;
  }
  return `document-${index + 1}`;
}

async function fileDataFor(input: Blob | File | UploadFileInput): Promise<Blob> {
  const data = "data" in input ? input.data : input;
  return typeof ReadableStream !== "undefined" && data instanceof ReadableStream
    ? new Response(data).blob() : data as Blob;
}

function streamFilename(source: UploadByteStream): string {
  const path = source.path instanceof URL ? decodeURIComponent(source.path.pathname)
    : source.path instanceof Uint8Array ? new TextDecoder().decode(source.path) : source.path;
  return path?.split(/[\\/]/).at(-1) || "document-1";
}

function multipartStream(source: UploadByteStream, filename: string, fields: Record<string, string>) {
  const boundary = `docslurp-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const quote = (value: string) => value.replace(/[\r\n"]/g, (character) => ({ "\r": "%0D", "\n": "%0A", '"': "%22" })[character]!);
  let sourceIterator: AsyncIterator<Uint8Array | string> | undefined;
  let stopped = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (const [name, value] of Object.entries(fields)) {
      yield encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    }
    yield encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${quote(filename)}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    sourceIterator = source[Symbol.asyncIterator]();
    while (!stopped) {
      const next = await sourceIterator.next();
      if (next.done) break;
      if (typeof next.value !== "string" && !(next.value instanceof Uint8Array)) throw new TypeError("Upload stream must yield strings or Uint8Array chunks.");
      const bytes = typeof next.value === "string" ? encoder.encode(next.value) : next.value;
      for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
        if (stopped) return;
        yield bytes.subarray(offset, offset + 64 * 1024);
      }
    }
    if (!stopped) yield encoder.encode(`\r\n--${boundary}--\r\n`);
  }
  const iterator = chunks();
  const dispose = (reason?: unknown) => {
    if (stopped) return;
    stopped = true;
    source.destroy?.();
    void sourceIterator?.return?.().catch(() => {});
    void iterator.return(undefined).catch(() => {});
    // End pending fetch reads even when a custom iterator cannot interrupt next().
    try { controller?.error(reason ?? new Error("Upload stream closed")); } catch {}
  };
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    async pull(value) {
      try {
        const next = await iterator.next();
        if (stopped) return;
        if (next.done) value.close();
        else value.enqueue(next.value);
      } catch (error) { dispose(error); }
    },
    cancel() { dispose(); },
  }, { highWaterMark: 0 });
  // Node sources may fail while fetch is sending multipart headers, before iteration starts.
  const observable = source as UploadByteStream & {
    once?: (event: string, listener: (error?: Error) => void) => unknown;
    off?: (event: string, listener: (error?: Error) => void) => unknown;
  };
  const onSourceError = (error?: Error) => dispose(error ?? new Error("Upload source failed"));
  observable.once?.("error", onSourceError);
  observable.once?.("close", () => { observable.off?.("error", onSourceError); });
  return { body, boundary, dispose };
}

function isStreamBody(body: unknown): boolean {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

function rejectUncopyableFields(input: object, keys: readonly string[]): void {
  for (const key of keys) {
    if (!(key in input)) continue;
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field?.enumerable) throw new TypeError(`Selection ${key} must be an enumerable own property.`);
    if (!("value" in field)) throw new TypeError(`Selection ${key} must be a data property.`);
  }
}

// Copies and JSON omit inherited/non-enumerable selectors. Refuse that loss
// before it can select a default target or widen a delegated capability.
const INTAKE_SELECTION_FIELDS = ["project", "projectId", "projectIds", "projectName", "project_id", "project_ids", "newProject", "templateKey", "orgId"] as const;

function rejectUncopyableIntakeSelection(input: object, plainProjection = false): void {
  rejectUncopyableFields(input, INTAKE_SELECTION_FIELDS);
  // Spreading any accessor can mutate previously checked selectors before they
  // are copied. Protocol containers must hold data; nested metadata is opaque.
  for (const key of Reflect.ownKeys(input)) {
    if (!("value" in Object.getOwnPropertyDescriptor(input, key)!)) throw new TypeError("Request fields must be data properties.");
  }
  for (const key of INTAKE_SELECTION_FIELDS) {
    const value = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (value === undefined) continue;
    if (key === "projectIds" || key === "project_ids") { copyStringRestriction(value, key); continue; }
    if (typeof value !== (key === "newProject" ? "boolean" : "string")) throw new TypeError(`Selection ${key} has an invalid value type.`);
  }
  // A copied hook can replace the entire protocol object after scope validation.
  // Refuse it at the original-input boundary, including batch query children.
  if (!plainProjection && "toJSON" in input) throw new TypeError("Request selections cannot use custom toJSON serialization.");
}

// Read array data slots once; custom iterators and element serializers cannot
// replace a capability allowlist or its origin restrictions.
function copyStringRestriction(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`Selection ${key} must be an array of strings.`);
  const result: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, String(i));
    if (!field || !("value" in field) || typeof field.value !== "string") throw new TypeError(`Selection ${key} must contain string data properties.`);
    result.push(field.value);
  }
  return result;
}

// Scope belongs to a URL/file-list envelope or upload options, never a file.
function rejectDirectFileSelection(input: object): void {
  rejectLegacyProjectOptions(input);
  for (const key of ["project", "newProject", "templateKey", "orgId"]) {
    if (key in input) throw new TypeError(`Pass intake selection ${key} in upload options or a URL/file-list envelope.`);
  }
}

function rejectLegacyProjectOptions(input: object): void {
  if (["workspace", "workspaces", "workspaceId", "workspaceIds", "workspaceName", "newWorkspace", "workspace_id", "workspace_ids"].some(key => key in input)) {
    throw new Error("Legacy workspace selection is no longer supported; use project or newProject.");
  }
}

export function createDocSlurpClient(options: DocSlurpClientOptions = {}) {
  rejectLegacyProjectOptions(options);
  rejectUncopyableIntakeSelection(options);
  for (const key of INTAKE_SELECTION_FIELDS) {
    if (key !== "project" && key in options) throw new TypeError("Pass the client project selection in project only.");
  }
  // Read server configuration at construction time; never import it into browser bundles.
  const env = typeof window === "undefined" && typeof process !== "undefined" ? process.env : undefined;
  const apiUrl = normalizeApiUrl(options.apiUrl ?? (env?.DOCSLURP_URL?.trim() || "https://docslurp.io"));
  // Precedence: apiKey option > accessToken option > DOCSLURP_API_KEY > DOCSLURP_TOKEN.
  // An explicit empty apiKey means a cookie session and disables every bearer source.
  let apiKey: string | undefined;
  let tokenSource: string | DocSlurpTokenProvider | undefined;
  if (options.apiKey !== undefined) apiKey = options.apiKey;
  else if (options.accessToken !== undefined) tokenSource = options.accessToken;
  else if (env?.DOCSLURP_API_KEY) apiKey = env.DOCSLURP_API_KEY;
  else tokenSource = env?.DOCSLURP_TOKEN?.trim() || undefined;
  assertBrowserSafeApiKey(apiKey);
  if (typeof tokenSource === "string") assertBrowserSafeApiKey(tokenSource);
  const hasBearer = Boolean(apiKey || tokenSource);
  /** The Authorization value for one request; never logged or included in errors. */
  // Concurrent 401s share one forced refresh, so a provider never rotates twice at once.
  let forcedRefresh: Promise<string> | null = null;
  async function bearer(forceRefresh = false): Promise<string | null> {
    if (apiKey) return apiKey;
    if (!tokenSource) return null;
    if (typeof tokenSource === "string") return tokenSource;
    const provider = tokenSource;
    const fetchToken = async (force: boolean) => {
      const value = await provider({ forceRefresh: force });
      if (typeof value !== "string" || !value) throw new Error("DocSlurp access token provider returned no token");
      assertBrowserSafeApiKey(value);
      return value;
    };
    if (!forceRefresh) return await fetchToken(false);
    forcedRefresh ??= fetchToken(true).finally(() => { forcedRefresh = null; });
    return await forcedRefresh;
  }
  assertSecureApiOrigin(apiUrl);
  if (!options.project?.trim() && (env?.DOCSLURP_WORKSPACE?.trim() || env?.DOCSLURP_WORKSPACE_ID?.trim())) throw new Error("Legacy workspace environment selection is no longer supported; set DOCSLURP_PROJECT.");
  const clientProject = options.project?.trim() || env?.DOCSLURP_PROJECT?.trim() || DEFAULT_PROJECT;
  const fetchImpl = options.fetch ?? fetch;

  const defaultTimeoutMs = positiveDuration(options.timeoutMs ?? 30_000, "timeoutMs");

  async function request<T>(
    path: string,
    init: RequestInit = {},
    requestOptions: RequestOptions = {},
    retryable = false,
    onAbort?: () => void,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    const credential = await bearer();
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    if (SEND_CLIENT_TAG) headers.set(CLIENT_HEADER, CLIENT_TAG);
    if (init.body == null && /^(POST|PUT|PATCH)$/i.test(init.method ?? "GET") && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    // A provider gets one forced refresh after a 401, when the body can be sent again.
    let refreshedAfter401 = typeof tokenSource !== "function" || isStreamBody(init.body);
    const timeoutMs = positiveDuration(requestOptions.timeoutMs ?? defaultTimeoutMs, "timeoutMs");
    const expiresAt = Date.now() + timeoutMs;
    const bound = deadline(timeoutMs, requestOptions.signal);
    if (onAbort) {
      if (bound.signal.aborted) onAbort();
      else bound.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      // Mutating or AI-backed calls are never retried unless explicitly idempotent.
      for (let attempt = 0; ; attempt++) {
        bound.signal.throwIfAborted();
        const response = await fetchImpl(`${apiUrl}${path}`, {
          ...init,
          // A body-less POST goes out as an empty JSON object: the API refuses an upload-path POST with no content type.
          ...(init.body == null && /^(POST|PUT|PATCH)$/i.test(init.method ?? "GET") ? { body: "{}" } : {}),
          credentials: init.credentials ?? (hasBearer ? "omit" : "include"),
          headers,
          signal: bound.signal,
        });
        if (response.status === 401 && !refreshedAfter401) {
          refreshedAfter401 = true;
          await response.body?.cancel();
          headers.set("Authorization", `Bearer ${await bearer(true)}`);
          attempt--; // The token refresh is not one of the 429/5xx retries.
          continue;
        }
        if (retryable && attempt < 2 && [429, 502, 503, 504].includes(response.status)) {
          const retryAfter = response.headers.get("retry-after");
          const seconds = retryAfter === null ? NaN : Number(retryAfter);
          const delayMs = Number.isFinite(seconds) ? seconds * 1000
            : retryAfter && Number.isFinite(Date.parse(retryAfter)) ? Date.parse(retryAfter) - Date.now()
            : 250 * 2 ** attempt;
          const waitMs = Math.max(0, delayMs);
          if (waitMs >= expiresAt - Date.now()) {
            const body = await readErrorBody(response);
            throw new DocSlurpApiError(publicHttpError(response.status), response.status, body, waitMs / 1000);
          }
          await response.body?.cancel();
          await sleep(waitMs, bound.signal);
          continue;
        }
        const contentType = response.headers.get("content-type") ?? "";
        const body: unknown = !response.ok ? await readErrorBody(response)
          : contentType.includes("application/json") ? await response.json() : await response.text();
        if (!response.ok) {
          const message = publicHttpError(response.status);
          throw new DocSlurpApiError(message, response.status, body, retryAfterSeconds(response.headers.get("retry-after")));
        }
        return body as T;
      }
    } catch (error) {
      if (bound.signal.aborted) throw bound.signal.reason;
      throw error;
    } finally {
      if (onAbort) bound.signal.removeEventListener("abort", onAbort);
      bound.dispose();
    }
  }

  /**
   * A call that takes an upload session's lock (part signing, file completion, the session read, confirm): a busy
   * session (409 `upload_session_busy`) or a rate limit (429) is waited out with backoff that honours Retry-After,
   * within the call's own deadline. These calls are idempotent, so repeating them is safe.
   */
  async function requestSessionCall<T>(path: string, init: RequestInit, requestOptions: RequestOptions = {}, retryable = false,
    /** Busy or rate-limited repeats allowed; the deadline bounds them either way. */
    busyAttempts = SESSION_BUSY_ATTEMPTS): Promise<T> {
    // One deadline for the call, all attempts and waits included: each attempt gets only the time that is left.
    const giveUpAt = Date.now() + positiveDuration(requestOptions.timeoutMs ?? defaultTimeoutMs, "timeoutMs");
    for (let attempt = 0; ; attempt++) {
      try {
        return await request<T>(path, init, { ...requestOptions, timeoutMs: Math.max(1, giveUpAt - Date.now()) }, retryable);
      } catch (error) {
        if (!isSessionBusyError(error) || attempt >= busyAttempts) throw error;
        // The server's Retry-After wins (even past the backoff cap) when it fits before the deadline; otherwise the
        // caller gets the busy answer, Retry-After included.
        const backoffMs = Math.min(SESSION_BUSY_MAX_DELAY_MS, 250 * 2 ** attempt);
        const delayMs = Math.max((error.retryAfterSeconds ?? 0) * 1000, backoffMs);
        // Too little time would be left for another attempt: answer with this busy reply now.
        if (Date.now() + delayMs + SESSION_RETRY_MIN_REMAINING_MS >= giveUpAt) throw error;
        await sleep(delayMs, requestOptions.signal ?? new AbortController().signal);
        // A sleep can overrun (a suspended timer, a busy event loop): past the deadline, answer with the last busy reply.
        if (giveUpAt - Date.now() < SESSION_RETRY_MIN_REMAINING_MS) throw error;
      }
    }
  }

  async function getRun(runId: string, requestOptions?: RequestOptions): Promise<ProjectRun> {
    const snapshot = await request<{ run: ProjectRun }>(
      `/v1/runs/${encodeURIComponent(runId)}/progress`, {}, requestOptions, true,
    );
    return snapshot.run;
  }

  function streamRunEvents(runId: string, streamOptions: RequestOptions = {}, endpoint = "events/stream"): AsyncGenerator<RunStreamEvent> {
    return streamEventsAt(`/v1/runs/${encodeURIComponent(runId)}/${endpoint}`, streamOptions);
  }

  /**
   * Live account activity over SSE. Runs until the signal aborts or timeoutMs
   * (default one hour) elapses; reconnect to keep listening. For clients that
   * cannot hold a stream open, poll getRunProgress or subscribe to webhooks.
   */
  async function* streamActivity(options: StreamActivityOptions = {}): AsyncGenerator<ActivityEvent> {
    rejectLegacyProjectOptions(options);
    const projectByRun = new Map<string, string | null>();
    const types = options.types ? new Set(options.types) : null;
    for await (const frame of streamEventsAt("/v1/runs/activity/stream", { ...options, timeoutMs: options.timeoutMs ?? 3_600_000 })) {
      if (frame.event === "activity-run") {
        const run = frame.data as JsonObject & { id?: string; projectId?: string };
        if (typeof run.id === "string") projectByRun.set(run.id, typeof run.projectId === "string" ? run.projectId : null);
        continue;
      }
      if (frame.event !== "activity-event") continue;
      const event = frame.data as JsonObject & { type?: string; runId?: string; documentId?: string | null; progress?: JsonObject; createdAt?: string };
      if (typeof event.type !== "string" || typeof event.runId !== "string") continue;
      if (types && !types.has(event.type)) continue;
      const projectId = projectByRun.get(event.runId) ?? null;
      if (options.projectId && projectId !== options.projectId) continue;
      yield {
        type: event.type,
        ...(frame.id === undefined ? {} : { id: frame.id }),
        runId: event.runId,
        projectId,
        documentId: typeof event.documentId === "string" ? event.documentId : null,
        progress: event.progress ?? {},
        ...(typeof event.createdAt === "string" ? { createdAt: event.createdAt } : {}),
        event,
      };
    }
  }

  async function* streamEventsAt(path: string, streamOptions: RequestOptions = {}, extraHeaders: Record<string, string> = {}, jsonBody?: string, maxFrameBytes?: number): AsyncGenerator<RunStreamEvent> {
    const bound = deadline(positiveDuration(streamOptions.timeoutMs ?? 300_000, "timeoutMs"), streamOptions.signal);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const onAbort = () => { void reader?.cancel().catch(() => {}); };
    try {
      bound.signal.throwIfAborted();
      const headers = new Headers({ ...extraHeaders, Accept: "text/event-stream" });
      // A POST carries its input in the body (never the URL); a refused token is retried with the same body.
      const method = jsonBody === undefined ? {} : { method: "POST", body: jsonBody };
      if (jsonBody !== undefined) headers.set("Content-Type", "application/json");
      const credential = await bearer();
      if (credential) headers.set("Authorization", `Bearer ${credential}`);
      if (SEND_CLIENT_TAG) headers.set(CLIENT_HEADER, CLIENT_TAG);
      let response = await fetchImpl(`${apiUrl}${path}`, {
        ...method, headers, credentials: hasBearer ? "omit" : "include", signal: bound.signal,
      });
      // A refused token before the stream opens: refresh once and reconnect (the server refused it before doing any work, so nothing replays).
      if (response.status === 401 && typeof tokenSource === "function") {
        await response.body?.cancel();
        headers.set("Authorization", `Bearer ${await bearer(true)}`);
        response = await fetchImpl(`${apiUrl}${path}`, { ...method, headers, credentials: "omit", signal: bound.signal });
      }
      if (!response.ok) {
        const body = await readErrorBody(response);
        const message = publicHttpError(response.status);
        throw new DocSlurpApiError(message, response.status, body, retryAfterSeconds(response.headers.get("retry-after")));
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
        await response.body?.cancel();
        throw Object.assign(new DocSlurpApiError("Expected a DocSlurp event stream", response.status, null), { [NOT_AN_EVENT_STREAM]: true });
      }
      reader = response.body.getReader();
      bound.signal.addEventListener("abort", onAbort, { once: true });
      bound.signal.throwIfAborted();
      for await (const frame of readSse(reader, maxFrameBytes)) {
        bound.signal.throwIfAborted();
        const data: unknown = JSON.parse(frame.data);
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid DocSlurp event payload");
        yield { event: frame.event, ...(frame.id === undefined ? {} : { id: frame.id }), data: data as RunStreamEvent["data"] };
      }
      bound.signal.throwIfAborted();
    } catch (error) {
      if (bound.signal.aborted) throw bound.signal.reason;
      throw error;
    } finally {
      bound.signal.removeEventListener("abort", onAbort);
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      bound.dispose();
    }
  }

  function streamRun(runId: string, options: RequestOptions = {}) {
    return streamRunEvents(runId, options);
  }


  const TERMINAL_JOB_STATES = new Set<JobState>(["completed", "failed", "cancelled"]);

  function getJob(jobId: string, requestOptions?: RequestOptions): Promise<JobStatus> {
    return request<JobStatus>(`/v1/jobs/${encodeURIComponent(jobId)}`, {}, requestOptions, true);
  }

  /**
   * Follows a job until it finishes: SSE from /v1/jobs/:id/events, falling back
   * to polling /v1/jobs/:id (every pollIntervalMs, default 2s) when the stream
   * is unavailable or drops. Yields a `status`, `progress` or `done` event.
   * `timeoutMs` (default five minutes) bounds the wait but never applies while the
   * job is `blocked` (waiting for credits or budget): the clock restarts on every
   * poll that sees `blocked`, so cancel with `signal` instead.
   */
  async function* streamJob(jobId: string, streamOptions: StreamJobOptions = {}): AsyncGenerator<JobEvent> {
    const timeoutMs = positiveDuration(streamOptions.timeoutMs ?? 300_000, "timeoutMs");
    const interval = positiveDuration(streamOptions.pollIntervalMs ?? 2_000, "pollIntervalMs");
    const signal = streamOptions.signal ?? new AbortController().signal;
    const deadlineAt = Date.now() + timeoutMs;
    let last: JobStatus | undefined;
    try {
      for await (const frame of streamEventsAt(`/v1/jobs/${encodeURIComponent(jobId)}/events`, { ...streamOptions, timeoutMs })) {
        const data = frame.data as JsonObject;
        if (frame.event !== "status" && frame.event !== "progress" && frame.event !== "done") continue;
        if (frame.event === "progress") {
          // Progress frames carry counts only; attach them to the last status (the server sends status first).
          if (!last) continue;
          const { id: _id, job: _job, ...counts } = data;
          last = { ...last, progress: counts as unknown as JobProgress } as JobStatus;
          yield { event: "progress", job: last, data };
          continue;
        }
        const reported = (data.job && typeof data.job === "object" ? data.job : data) as JobStatus & { progress?: JobProgress };
        // Status frames carry no counts: keep the last known progress.
        const kept = (last as (JobStatus & { progress?: JobProgress }) | undefined)?.progress;
        const job = reported.progress || !kept ? reported : { ...reported, progress: kept };
        last = job;
        yield { event: frame.event, job, data };
        if (frame.event === "done" || TERMINAL_JOB_STATES.has(job.status)) return;
      }
    } catch (error) {
      signal.throwIfAborted();
      // Unavailable, dropped or timed-out stream: fall through to polling.
    }
    let limit = deadlineAt;
    for (;;) {
      const job = await getJob(jobId, { signal });
      const changed = !last || last.status !== job.status || JSON.stringify(last.queue) !== JSON.stringify(job.queue)
        || last.runIds.join() !== job.runIds.join();
      last = job;
      const done = TERMINAL_JOB_STATES.has(job.status);
      if (changed || done) yield { event: done ? "done" : "status", job, data: { job } };
      if (done) return;
      if (job.status === "blocked") limit = Date.now() + timeoutMs;
      if (Date.now() >= limit) throw new DocSlurpTimeoutError(`Job ${jobId} did not finish within ${timeoutMs} ms; it keeps running.`);
      await sleep(interval, signal);
    }
  }

  function estimateAt(path: string, body: unknown, requestOptions?: RequestOptions): Promise<EstimateResponse> {
    return request<EstimateResponse>(path, jsonRequest("POST", body ?? {}), requestOptions);
  }
  const wsPath = (ref: string | undefined) => `/v1/projects/${encodeURIComponent(ref?.trim() || clientProject)}`;

  /** What switching a project to `mode` would cost. */
  function estimateIndexingMode(mode: IndexingMode, input: { project?: string; speedBoost?: boolean } = {}, requestOptions?: RequestOptions): Promise<{ pages: number; estimatedCredits: number | null; billing?: "enforced" | "disabled"; job: "none" | "full-index" | "build-maps" | "embed-pages" }> {
      rejectLegacyProjectOptions(input);
    return request(`${wsPath(input.project)}/indexing-mode/estimate`, jsonRequest("POST", { mode, speedBoost: input.speedBoost }), requestOptions);
  }

  async function getRunProgress(runId: string, options?: RequestOptions): Promise<RunProgressSnapshot> {
    return validateRunSnapshot(await request<unknown>(`/v1/runs/${encodeURIComponent(runId)}/progress`, {}, options, true), runId);
  }

  async function* streamProgress(runId: string, options: StreamProgressOptions = {}): AsyncGenerator<RunProgressSnapshot> {
    const transport = options.transport ?? "auto";
    if (!["auto", "sse", "poll"].includes(transport)) throw new RangeError("Invalid progress transport");
    const timeout = positiveDuration(options.timeoutMs ?? 300_000, "timeoutMs");
    const optional = (value: number | undefined, name: string) => value === undefined ? undefined : positiveDuration(value, name);
    const idleTimeout = optional(options.idleTimeoutMs, "idleTimeoutMs");
    const heartbeat = optional(options.heartbeatMs, "heartbeatMs");
    const interval = positiveDuration(options.pollIntervalMs ?? 1_000, "pollIntervalMs");
    const bound = deadline(timeout, options.signal);
    const idle = new AbortController();
    const watch = linkedSignal(bound.signal, idle.signal);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const progressed = () => {
      if (idleTimeout === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(new DocSlurpTimeoutError(`Run ${runId} made no progress for ${idleTimeout}ms; it may still be queued or processing`, last?.run)), idleTimeout);
    };
    const expiresAt = Date.now() + timeout;
    const remaining = () => ({ signal: watch.signal, timeoutMs: Math.max(1, expiresAt - Date.now()) });
    let last: RunProgressSnapshot | undefined;
    let lastFingerprint: string | undefined;
    let lastYieldAt = Date.now();
    /** True when the snapshot differs from the previous one. */
    const changed = (snapshot: RunProgressSnapshot) => {
      const fingerprint = JSON.stringify(snapshot);
      if (fingerprint === lastFingerprint) return false;
      lastFingerprint = fingerprint; last = snapshot; progressed();
      return true;
    };
    /** Ms until the next heartbeat re-yield is due, or undefined when heartbeats are off or nothing was seen yet. */
    const heartbeatDue = () => heartbeat === undefined || !last ? undefined : Math.max(0, lastYieldAt + heartbeat - Date.now());
    progressed();
    try {
      if (transport !== "poll") {
        // A pending frames.next() can outlive an early return, so the stream gets its own abort.
        const stop = new AbortController();
        const streamSignal = linkedSignal(watch.signal, stop.signal);
        const frames = streamRunEvents(runId, { ...remaining(), signal: streamSignal.signal }, "progress/stream");
        const pull = () => { const pending = frames.next(); pending.catch(() => {}); return pending; };
        try {
          let next = pull();
          while (true) {
            const due = heartbeatDue();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const result = due === undefined ? await next : await Promise.race([
              next, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), due); }),
            ]).finally(() => clearTimeout(timer));
            if (result === null) { lastYieldAt = Date.now(); yield last!; continue; }
            if (result.done) break;
            next = pull();
            const frame = result.value;
            if (frame.event === "heartbeat") continue;
            if (frame.event === "activity-error" || frame.event === "error") throw new DocSlurpApiError("Run progress access ended", 403, frame.data);
            if (frame.event !== "snapshot") continue;
            const snapshot = validateRunSnapshot(frame.data, runId);
            if (changed(snapshot)) { lastYieldAt = Date.now(); yield snapshot; }
            if (runSnapshotTerminal(snapshot)) return;
          }
          if (transport === "sse") throw new Error("Run progress stream ended before a terminal snapshot");
        } catch (error) {
          watch.signal.throwIfAborted();
          const unsupported = error instanceof DocSlurpApiError && [200, 405, 406, 415, 429, 501, 502, 503, 504].includes(error.status);
          const network = error instanceof TypeError;
          if (transport !== "auto" || (!unsupported && !network)) throw error;
        } finally {
          stop.abort();
          await frames.return(undefined).catch(() => {});
          streamSignal.dispose();
        }
      }
      while (true) {
        watch.signal.throwIfAborted();
        const snapshot = await getRunProgress(runId, remaining());
        if (changed(snapshot) || heartbeatDue() === 0) { lastYieldAt = Date.now(); yield snapshot; }
        if (runSnapshotTerminal(snapshot)) return;
        await sleep(interval, watch.signal);
      }
    } catch (error) {
      if (bound.signal.aborted && bound.signal.reason instanceof DocSlurpTimeoutError) {
        throw new DocSlurpTimeoutError(`Stopped watching run ${runId} after ${timeout}ms; it may still be queued or processing`, last?.run);
      }
      // The request's remaining-budget timer can fire before the outer deadline.
      if (error instanceof DocSlurpTimeoutError && !error.run) {
        throw new DocSlurpTimeoutError(error.message, last?.run);
      }
      throw error;
    } finally {
      clearTimeout(idleTimer);
      watch.dispose();
      bound.dispose();
    }
  }

  async function listRunsPage(input: PageInput = {}, options?: RequestOptions): Promise<ListPage<"runs", ProjectRun>> {
    const params = new URLSearchParams();
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.cursor) params.set("cursor", input.cursor);
    const query = params.toString();
    return await request<ListPage<"runs", ProjectRun>>(`/v1/runs${query ? `?${query}` : ""}`, {}, options, true);
  }

  async function* iterateRuns(input: Omit<PageInput, "cursor"> = {}, options?: RequestOptions): AsyncGenerator<ProjectRun> {
    let cursor: string | undefined;
    do {
      const page = await listRunsPage({ ...input, cursor }, options);
      yield* page.runs;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  async function listDocumentsPage(input: ListDocumentsInput = {}, requestOptions?: RequestOptions): Promise<ListPage<"documents", DocumentRecord>> {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    const params = new URLSearchParams({ project: input.project?.trim() || clientProject });
    if (input.runId) params.set("runId", input.runId);
    if (input.tags) params.set("tags", input.tags);
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.cursor) params.set("cursor", input.cursor);
    return await request<ListPage<"documents", DocumentRecord>>(`/v1/documents?${params.toString()}`, {}, requestOptions, true);
  }

  async function* iterateDocuments(input: Omit<ListDocumentsInput, "cursor" | "maxItems"> = {}, requestOptions?: RequestOptions): AsyncGenerator<DocumentRecord> {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    let cursor: string | undefined;
    do {
      const page = await listDocumentsPage({ ...input, cursor }, requestOptions);
      yield* page.documents;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  async function waitForRun(runId: string, waitOptions: WaitForRunOptions = {}): Promise<ProjectRun> {
    const timeoutMs = positiveDuration(waitOptions.timeoutMs ?? 300_000, "timeoutMs");
    const pollIntervalMs = positiveDuration(waitOptions.pollIntervalMs ?? 1_000, "pollIntervalMs");
    const bound = deadline(timeoutMs, waitOptions.signal);
    const expiresAt = Date.now() + timeoutMs;
    let run: ProjectRun | undefined;
    try {
      while (true) {
        run = await getRun(runId, { signal: bound.signal, timeoutMs: Math.max(1, expiresAt - Date.now()) });
        // A run the worker paused for spend (credits, a budget, a plan) resumes by itself once the org may spend,
        // so it is waiting, not failed; the timeout carries it with its pauseReason. Any other pause, a
        // cancellation or a dead letter will not move without someone acting, so those end the wait.
        if (run.status === "failed" || (!isSpendPaused(run) && ["paused", "cancelled", "dead-letter"].includes(run.controlState ?? ""))) {
          throw new DocSlurpRunError("We couldn’t finish processing this run. Check its status and try again.", run);
        }
        if (run.status === "completed") {
          if (waitOptions.failOnDocumentFailures && runOutcome(run) !== "succeeded") {
            throw new DocSlurpRunError(runOutcome(run) === "failed"
              ? "Every document in this run failed. Check its status and try again."
              : `${run.failedDocuments ?? "Some"} of ${run.totalDocuments ?? "the"} documents in this run failed; the rest are searchable.`, run);
          }
          return run;
        }
        await sleep(pollIntervalMs, bound.signal);
      }
    } catch (error) {
      if (bound.signal.aborted && bound.signal.reason instanceof DocSlurpTimeoutError) {
        throw new DocSlurpTimeoutError(
          run && isSpendPaused(run)
            ? `Run ${runId} is paused (${run.pauseReason}) and resumes when the organization can spend again; stopped waiting after ${timeoutMs}ms`
            : `Run ${runId} did not complete within ${timeoutMs}ms; it may still be queued or processing`,
          run,
        );
      }
      // The request's remaining-budget timer can fire before the outer deadline.
      if (error instanceof DocSlurpTimeoutError && !error.run) {
        throw new DocSlurpTimeoutError(error.message, run);
      }
      throw error;
    } finally {
      bound.dispose();
    }
  }

  /**
   * Where an upload or URL ingest lands. An explicit per-call project wins
   * (the server finds it by ID, slug or name, or creates it from the name).
   * Otherwise newProject or a templateKey asks the server for a new
   * self-titled project, and anything else goes to the client project.
   */
  function intakeTarget(input: { newProject?: boolean; templateKey?: string; project?: string }): { newProject: boolean; project?: string } {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    const explicit = input.project?.trim();
    if (explicit) return { newProject: false, project: explicit };
    if (input.newProject || input.templateKey) return { newProject: true };
    return { newProject: false, project: clientProject };
  }

  /** Per-call project, else the client project ("default" unless configured). */
  function inProject<T extends { project?: string }>(input: T): T {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    return { ...input, project: input.project?.trim() || clientProject };
  }

  /** "/v1/extracts" for extract() calls (marked with EXTRACT_MODE on the options), else "/v1/uploads". */
  function intakeBase(options: object | undefined): string {
    return options && (options as { [EXTRACT_MODE]?: ExtractOptions })[EXTRACT_MODE] ? "/v1/extracts" : "/v1/uploads";
  }

  /** The extract options an extract() call adds to the intake request. */
  function extractFields(options: object | undefined): Record<string, string | number | boolean> {
    const extract = options ? (options as { [EXTRACT_MODE]?: ExtractOptions })[EXTRACT_MODE] : undefined;
    if (!extract) return {};
    return {
      ...(extract.retentionDays !== undefined ? { retentionDays: extract.retentionDays } : {}),
      ...(extract.notifyEmail !== undefined ? { notifyEmail: extract.notifyEmail } : {}),
      ...(extract.download ? { download: extract.download } : {}),
    };
  }

  /** Quality is a pipeline override; Speed boost is an explicit request-level opt-in. */
  function pipelineFields(metadata: { quality?: QualityMode; readScans?: boolean; visuals?: Visuals; speedBoost?: boolean; chartExport?: ChartExportOverride }): { pipeline?: { quality?: QualityMode; readScans?: boolean; visuals?: Visuals; chartExport?: ChartExportOverride }; speedBoost?: boolean } {
    const pipeline = {
      ...(metadata.quality ? { quality: metadata.quality } : {}),
      ...(metadata.readScans !== undefined ? { readScans: metadata.readScans } : {}),
      ...(metadata.visuals ? { visuals: metadata.visuals } : {}),
      ...(metadata.chartExport ? { chartExport: { tier: metadata.chartExport.tier } } : {}),
    };
    return { ...(Object.keys(pipeline).length ? { pipeline } : {}),
      ...(metadata.speedBoost !== undefined ? { speedBoost: metadata.speedBoost } : {}) };
  }

  function uploadUrls(input: UploadUrlsInput, options?: RequestOptions): Promise<UploadResponse> {
    assertClientCanonicalIds(canonicalIdsOf(input, undefined));
    const { idempotencyKey, urls, orgId, templateKey } = input;
    const body = { urls, orgId, templateKey, tags: input.tags, ...intakeTarget(input), ...extractFields(input), ...pipelineFields(input) };
    return request(`${intakeBase(input)}/url`, {
      ...jsonRequest("POST", body),
      headers: { "Content-Type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
    }, options, Boolean(idempotencyKey));
  }

  function search(input: SearchInput, options?: RequestOptions): SearchRequest;
  function search(input: SearchBatchInput, options?: RequestOptions): Promise<SearchBatchResponse>;
  function search(input: SearchInput | SearchBatchInput, options?: RequestOptions): SearchRequest | Promise<SearchBatchResponse> {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    if ("queries" in input) {
      rejectUncopyableFields(input, ["queries", "concurrency"]);
      for (const key of INTAKE_SELECTION_FIELDS) if (key in input) throw new TypeError("Pass batch search selections in each query.");
      if (!Array.isArray(input.queries) || input.queries.length < 1 || input.queries.length > 20) throw new RangeError("search accepts 1–20 queries.");
      const queries: SearchInput[] = [];
      for (let i = 0; i < input.queries.length; i++) {
        const field = Object.getOwnPropertyDescriptor(input.queries, String(i));
        if (!field || !("value" in field)) throw new TypeError("Batch queries must be data properties.");
        queries.push(inProject(field.value));
      }
      const concurrency = input.concurrency ?? 4;
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new RangeError("Search concurrency must be an integer from 1 to 4.");
      return request<SearchBatchResponse>("/v1/search", jsonRequest("POST", { queries, concurrency }), options);
    }
    const response = request<SearchResponse>("/v1/search", jsonRequest("POST", inProject(input)), options);
    return Object.assign(response, { async *[Symbol.asyncIterator]() { yield* (await response).results; } });
  }


  /** Events of one streamed search; falls back to the JSON endpoint only when the stream never started (see {@link SearchStreamOptions}). */
  function searchStream(input: SearchStreamInput, options: SearchStreamOptions = {}): SearchStream {
    rejectLegacyProjectOptions(input);
    rejectUncopyableIntakeSelection(input);
    if (typeof input?.q !== "string") throw new TypeError("searchStream accepts one query string; use search() for batches.");
    if ("queries" in input) throw new TypeError("searchStream does not accept a queries batch; use search().");
    const transportMode = options.transport ?? "auto";
    if (!["auto", "sse", "json"].includes(transportMode)) throw new RangeError("Invalid search stream transport");
    const { transport: _transport, ...callerOptions } = options;
    // Closing the iterator early stops the request through this controller, unless `response` still wants the answer.
    const stop = new AbortController();
    const requestOptions: RequestOptions = { ...callerOptions, signal: callerOptions.signal ? AbortSignal.any([callerOptions.signal, stop.signal]) : stop.signal };
    const target = inProject(input);
    const { stats, ...searchFields } = target;
    let used: "sse" | "json" = transportMode === "json" ? "json" : "sse";
    let settle!: { resolve(value: SearchResponse): void; reject(error: unknown): void };
    const response = new Promise<SearchResponse>((resolve, reject) => { settle = { resolve, reject }; });
    response.catch(() => {}); // A caller that only iterates never sees an unhandled rejection from this promise.
    let final: SearchResponse | undefined;
    const startedAt = Date.now();

    const interrupted = () => new DocSlurpApiError(publicHttpError(502), 502, { error: { code: "stream_interrupted" } });

    async function* events(): AsyncGenerator<SearchStreamEvent> {
      try {
        // True once any frame arrived: the server has accepted the search and may bill it, so a second search is never issued.
        let received = false;
        if (transportMode !== "json") {
          try {
            const body = JSON.stringify({ ...searchFields, ...(stats === undefined ? {} : { stats }) });
            for await (const frame of streamEventsAt("/v1/search/stream", requestOptions, {}, body, SEARCH_STREAM_MAX_FRAME_BYTES)) {
              received = true;
              const event = frame.data as unknown as SearchStreamEvent;
              if (!event || !SEARCH_STREAM_EVENT_TYPES.has(event.type)) continue;
              if (event.type === "search.error") {
                const { code, status } = event.error ?? {};
                const failure = new DocSlurpApiError(publicHttpError(status ?? 500), typeof status === "number" ? status : 500, { error: { code } });
                throw new SearchStreamFailure(failure);
              }
              if (event.type === "search.results") final = event.response;
              yield event;
              if (event.type === "search.done") break;
            }
            if (!final) throw new SearchStreamDropped();
          } catch (error) {
            if (error instanceof SearchStreamFailure) throw error.cause;
            // The caller's abort and the deadline are final.
            if (requestOptions.signal?.aborted || error instanceof DocSlurpTimeoutError) throw error;
            // A drop after search.results keeps the answer.
            if (final) return;
            // After the first frame: a drop, a malformed frame or a stream without search.results is an error, never a second search.
            const malformed = error instanceof SyntaxError || (error instanceof Error && error.message === "Invalid DocSlurp event payload") || (error instanceof Error && /exceeds \d+ MiB/.test(error.message));
            if (received || malformed) throw interrupted();
            // Not started: only a missing endpoint or a non-stream 2xx may fall back. Auth, billing, rate-limit and validation refusals are real answers.
            if (error instanceof DocSlurpApiError) {
              const missing = [404, 405, 406, 501].includes(error.status) || (error as unknown as Record<symbol, unknown>)[NOT_AN_EVENT_STREAM] === true;
              if (!missing) throw error;
            }
            if (transportMode === "sse") throw error;
          }
          if (final) return;
        }
        used = "json";
        const body = await request<SearchResponse>("/v1/search", jsonRequest("POST", searchFields), requestOptions);
        final = body;
        const searchId = `json-${body.sessionId}`;
        let seq = 0;
        const envelope = () => ({ searchId, seq: seq++, elapsedMs: Date.now() - startedAt });
        const projectId = searchFields.project;
        yield { ...envelope(), type: "search.started", protocol: 1, ...(projectId ? { projectId } : {}), cached: false };
        yield { ...envelope(), type: "search.results", ids: body.results.map(result => searchResultId(result)), response: body };
        yield { ...envelope(), type: "search.done", sessionId: body.sessionId, resultCount: body.results.length };
      } catch (error) {
        settle.reject(error);
        throw error;
      } finally {
        if (final) settle.resolve(final);
        else settle.reject(new Error("DocSlurp search stream closed before search.results"));
      }
    }

    // One pump drives the request. Events are buffered for the single iterator, so `response` and iteration work in either order.
    const buffer: SearchStreamEvent[] = [];
    let pumped = false;
    let finished = false;
    let failure: { error: unknown } | undefined;
    let iterating = false;
    let consumerClosed = false;
    let wantsResponse = false;
    let wake: (() => void) | undefined;
    const pump = () => {
      if (pumped) return;
      pumped = true;
      void (async () => {
        try { for await (const event of events()) if (!consumerClosed) { buffer.push(event); wake?.(); } }
        catch (error) { failure = { error }; }
        finally { finished = true; wake?.(); }
      })();
    };
    return {
      [Symbol.asyncIterator](): AsyncIterator<SearchStreamEvent> {
        if (iterating) throw new Error("A search stream can be iterated once; read `response` for the answer again.");
        iterating = true;
        pump();
        return {
          async next() {
            while (true) {
              const event = buffer.shift();
              if (event) return { value: event, done: false };
              if (finished) {
                if (failure) { const { error } = failure; failure = undefined; throw error; }
                return { value: undefined, done: true };
              }
              await new Promise<void>(resolve => { wake = resolve; });
              wake = undefined;
            }
          },
          async return() {
            consumerClosed = true;
            buffer.length = 0;
            if (!wantsResponse) stop.abort(new Error("DocSlurp search stream closed by the caller"));
            return { value: undefined, done: true };
          },
        };
      },
      get transport() { return used; },
      get response() {
        wantsResponse = true;
        pump();
        return response;
      },
    };
  }

  function upload(input: Array<Blob | File | UploadFileInput>, options?: UploadOptions): Promise<UploadResponse>;
  function upload(input: UploadUrlsInput, options?: UploadOptions): Promise<UploadResponse>;
  function upload(input: UploadInput, options?: UploadOptions): Promise<UploadResponse>;
  function upload(input: Blob | UploadFileInput | UploadByteStream, options?: UploadOptions): Promise<UploadResponse>;
  async function upload(input: UploadUrlsInput | UploadInput | Blob | UploadFileInput | UploadByteStream | Array<Blob | File | UploadFileInput>, options: UploadOptions = {}): Promise<UploadResponse> {
    rejectLegacyProjectOptions(input);
    rejectLegacyProjectOptions(options);
    rejectUncopyableIntakeSelection(input);
    rejectUncopyableIntakeSelection(options);
    if (Array.isArray(input) && ("urls" in input || "files" in input)) {
      throw new TypeError("Upload arrays cannot also be URL/file-list envelopes.");
    }
    if (Array.isArray(input) || (!("urls" in input) && !("files" in input))) rejectDirectFileSelection(input);
    // Preserve validated scope before file iterators or source preparation can
    // mutate caller-owned containers. Native files/streams keep their identity.
    if (!Array.isArray(input) && ("urls" in input || "files" in input)) input = { ...input };
    options = { ...options };
    const inputFiles = Array.isArray(input) ? input : "files" in input ? input.files : [];
    for (const file of inputFiles) rejectDirectFileSelection(file);
    // Optional undefined values do not override an envelope's explicit scope.
    // Spread retains symbol metadata used by extract's shared upload transport.
    options = { ...options };
    for (const key of ["project", "orgId", "newProject", "templateKey"] as const) {
      if (options[key] === undefined) delete options[key];
    }
    assertClientCanonicalIds(canonicalIdsOf(input, options));
    if ("urls" in input) return uploadUrls({ ...input, ...options }, options);
    if (Array.isArray(input)) input = { files: input };
    const metadata = "files" in input ? { ...input, ...options } : options;
    if ("data" in input && input.data instanceof ReadableStream && options.directUpload !== false) {
      const reader = input.data.getReader();
      const source: UploadByteStream = {
        async *[Symbol.asyncIterator]() {
          try { while (true) { const next = await reader.read(); if (next.done) break; yield next.value; } }
          finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        },
        destroy() { void reader.cancel().catch(() => {}); },
      };
      return uploadStreamDirect(source, metadata, { ...options, filename: options.filename ?? input.filename, canonicalId: options.canonicalId ?? input.canonicalId, path: options.path ?? input.path });
    }
    const fields: Record<string, string> = {};
    if (metadata.orgId) fields.orgId = metadata.orgId;
    if (metadata.tags) fields.tags = JSON.stringify(metadata.tags);
    const target = intakeTarget(metadata);
    if (target.project) fields.project = target.project;
    if (target.newProject) fields.newProject = "true";
    if (options.canonicalId) fields.canonicalId = options.canonicalId;
    if (options.path) fields.path = options.path;
    if (metadata.templateKey) fields.templateKey = metadata.templateKey;
    if (metadata.indexingMode) fields.indexingMode = metadata.indexingMode;
    if (metadata.quality || metadata.readScans !== undefined || metadata.chartExport) fields.pipeline = JSON.stringify(pipelineFields(metadata).pipeline);
    if (metadata.speedBoost !== undefined) fields.speedBoost = String(metadata.speedBoost);
    for (const [name, value] of Object.entries(extractFields(options))) fields[name] = String(value);
    const headers = new Headers();
    if (metadata.idempotencyKey) headers.set("Idempotency-Key", metadata.idempotencyKey);
    if (Symbol.asyncIterator in input && options.directUpload !== false) {
      return uploadStreamDirect(input, metadata, options);
    }
    if (Symbol.asyncIterator in input) {
      const stream = multipartStream(input, options.filename ?? streamFilename(input), fields);
      try {
        headers.set("Content-Type", `multipart/form-data; boundary=${stream.boundary}`);
        const init: RequestInit & { duplex: "half" } = { body: stream.body, headers, method: "POST", duplex: "half" };
        // A consumed source cannot be replayed, even with an idempotency key.
        return await request<UploadResponse>(`${intakeBase(options)}/bulk`, init, options, false, stream.dispose);
      } finally { stream.dispose(); }
    }
    const files = "files" in input ? input.files : [input];
    if (files.length === 1 && "data" in files[0] && files[0].data instanceof ReadableStream && options.directUpload !== false) {
      return upload(files[0], { ...metadata, ...options });
    }
    if (options.directUpload !== false && files.some((file) => "data" in file && file.data instanceof ReadableStream)) {
      throw new TypeError("Upload ReadableStream files individually to keep transfers bounded in memory.");
    }
    const blobs = await Promise.all(files.map((file) => fileDataFor(file)));
    const names = files.map((file, index) => options.filename ?? fileNameFor(file, index));
    const canonicalIds = files.map((file) => ("data" in file && file.canonicalId) || null);
    const paths = files.map((file, index) => ("data" in file && file.path) || (index === 0 && files.length === 1 ? options.path ?? "" : ""));
    const mode = options.directUpload ?? "auto";
    if (mode !== false) {
      return uploadDirect({ blobs, names, canonicalIds: canonicalIds.map((id, index) => id || (index === 0 && files.length === 1 ? options.canonicalId ?? null : null)), paths, metadata, target }, options);
    }
    const form = new FormData();
    for (const [index, blob] of blobs.entries()) form.append("files", blob, names[index]);
    delete fields.path;
    if (paths.some(Boolean)) fields.paths = JSON.stringify(paths);
    if (!fields.canonicalId && canonicalIds.some(Boolean)) fields.canonicalIds = JSON.stringify(canonicalIds);
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    const send = () => request<UploadResponse>(`${intakeBase(options)}/bulk`, { body: form, headers, method: "POST" }, options, Boolean(metadata.idempotencyKey));
    if (!metadata.idempotencyKey) return send();
    // With a key the request is safe to repeat: a coded 409 that says the first request with this key is still running
    // (`idempotency_in_flight`) or the server is briefly busy (`upload_session_busy`) is waited out with backoff, honouring
    // Retry-After, until the request timeout; the repeat replays the first request's response instead of uploading twice.
    const giveUpAt = Date.now() + (options.timeoutMs ?? defaultTimeoutMs);
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof DocSlurpApiError) || error.status !== 409 || (error.code !== "idempotency_in_flight" && error.code !== "upload_session_busy") || options.signal?.aborted) throw error;
        const wait = Math.max(Math.min(2_000, 250 * 2 ** attempt), (error.retryAfterSeconds ?? 0) * 1000);
        if (Date.now() + wait >= giveUpAt) throw error;
        await sleep(wait, options.signal ?? new AbortController().signal);
      }
    }
  }

  /**
   * Extract: exactly like upload (files, streams, URLs, direct storage
   * transfer; the same project rules and partial success), except the files
   * and every output are deleted when the retention window ends. The response
   * adds `extract` (id, expiresAt, download state).
   */
  function extract(input: Array<Blob | File | UploadFileInput>, options?: UploadOptions & ExtractOptions): Promise<ExtractResponse>;
  function extract(input: UploadUrlsInput, options?: UploadOptions & ExtractOptions): Promise<ExtractResponse>;
  function extract(input: UploadInput, options?: UploadOptions & ExtractOptions): Promise<ExtractResponse>;
  function extract(input: Blob | UploadFileInput | UploadByteStream, options?: UploadOptions & ExtractOptions): Promise<ExtractResponse>;
  async function extract(input: UploadUrlsInput | UploadInput | Blob | UploadFileInput | UploadByteStream | Array<Blob | File | UploadFileInput>, options: UploadOptions & ExtractOptions = {}): Promise<ExtractResponse> {
    rejectLegacyProjectOptions(input);
    rejectLegacyProjectOptions(options);
    rejectUncopyableIntakeSelection(input);
    rejectUncopyableIntakeSelection(options);
    const { retentionDays, notifyEmail, download, ...rest } = options;
    if (retentionDays !== undefined && (!Number.isInteger(retentionDays) || retentionDays < 1)) throw new RangeError("retentionDays must be a positive whole number of days.");
    const marked = { ...rest, [EXTRACT_MODE]: { retentionDays, notifyEmail, download } } as UploadOptions;
    return await upload(input as UploadInput, marked) as ExtractResponse;
  }

  async function waitUploadSession(path: string, options: UploadOptions): Promise<UploadResponse> {
    const timeoutMs = positiveDuration(options.timeoutMs ?? 30 * 60_000, "timeoutMs");
    const expiresAt = Date.now() + timeoutMs;
    const bound = deadline(timeoutMs, options.signal);
    let pollDelayMs = 250;
    let transientFailures = 0;
    try {
      while (true) {
        let retryDelayMs = pollDelayMs;
        try {
          // This loop owns status retries; retrying inside request would multiply polling traffic.
          const session = await request<UploadSession>(`${path}?statusOnly=true`, {}, { ...options, signal: bound.signal });
          transientFailures = 0;
          if (session.result) return session.result;
          if (["failed", "aborted", "expired"].includes(session.status)) throw new Error(`Upload session ${session.status}`);
        } catch (error) {
          if (!(error instanceof DocSlurpApiError)) throw error;
          if (error.status !== 429 && (![502, 503, 504].includes(error.status) || ++transientFailures > 2)) throw error;
          // Uploaded bytes may already have started a run. Keep observing the same session,
          // respecting the server's full wait and the original cancellation/deadline bound.
          retryDelayMs = Math.max(retryDelayMs, (error.retryAfterSeconds ?? 0) * 1000);
        }
        // A very long Retry-After must not overflow setTimeout and turn into rapid polling.
        await sleep(Math.min(retryDelayMs, Math.max(0, expiresAt - Date.now())), bound.signal);
        pollDelayMs = Math.min(5_000, pollDelayMs * 2);
      }
    } finally { bound.dispose(); }
  }

  async function uploadStreamDirect(source: UploadByteStream, metadata: UploadOptions, options: UploadOptions): Promise<UploadResponse> {
    const bound = deadline(options.timeoutMs ?? 30 * 60_000, options.signal);
    const stopped = new AbortController();
    let transferCompleted = false;
    const signal = AbortSignal.any([bound.signal, stopped.signal]);
    const transferOptions = { ...options, signal };
    const iterator = source[Symbol.asyncIterator]();
    const close = () => { source.destroy?.(); void iterator.return?.().catch(() => {}); };
    signal.addEventListener("abort", close, { once: true });
    const observable = source as UploadByteStream & { on?: (event: string, listener: (error: Error) => void) => unknown; off?: (event: string, listener: (error: Error) => void) => unknown };
    const onSourceError = (error: Error) => stopped.abort(error);
    observable.on?.("error", onSourceError);
    let sessionPath: string | undefined;
    const active = new Set<Promise<void>>();
    let failure: unknown;
    try {
      signal.throwIfAborted();
      const session = await postUploadSession<UploadSession>(`${intakeBase(options)}/direct/sessions`, {
        ...intakeTarget(metadata), ...extractFields(options), orgId: metadata.orgId, tags: metadata.tags,
        templateKey: metadata.templateKey, indexingMode: metadata.indexingMode, ...pipelineFields(metadata),
        files: [{ clientId: "0", filename: options.filename ?? streamFilename(source), mimeType: "application/octet-stream",
          canonicalId: options.canonicalId, path: options.path }],
      }, transferOptions, metadata.idempotencyKey ?? newIdempotencyKey());
      sessionPath = `/v1/uploads/direct/sessions/${encodeURIComponent(session.sessionId)}`;
      const descriptor = session.files[0];
      if (!descriptor || descriptor.mode !== "multipart") throw new Error("Stream upload requires a multipart session");
      const partSize = descriptor.partSize ?? 16 * 1024 * 1024;
      if (!Number.isSafeInteger(partSize) || partSize < 1) throw new Error("Invalid upload part size");
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let buffer = new Uint8Array(partSize);
      let used = 0;
      let sizeBytes = 0;
      let partNumber = 0;
      const send = async (bytes: Uint8Array) => {
        if (failure) throw failure;
        signal.throwIfAborted();
        const number = ++partNumber;
        if (number > 10_000) throw new RangeError("Stream exceeds the multipart upload part limit");
        const signed = await requestSessionCall<{ parts: Array<{ partNumber: number; url: string }> }>(`${sessionPath}/files/${encodeURIComponent(descriptor.id)}/parts/sign`, jsonRequest("POST", { partNumbers: [number] }), transferOptions);
        const url = signed.parts.find((part) => part.partNumber === number)?.url;
        if (!url) throw new Error(`No upload URL for part ${number}`);
        const task = putToStorage(url, new Blob([bytes as Uint8Array<ArrayBuffer>]), undefined, transferOptions).then((etag) => {
          if (!etag) throw new Error(`Storage returned no ETag for part ${number}`);
          parts.push({ partNumber: number, etag });
        }).catch((error) => { failure ??= error; }).finally(() => { active.delete(task); });
        active.add(task);
        if (active.size >= 3) await Promise.race(active);
        if (failure) throw failure;
      };
      while (true) {
        // Abort even when a custom source's next() never resolves.
        const next = await new Promise<IteratorResult<Uint8Array | string>>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          else Promise.resolve(iterator.next()).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        });
        if (next.done) break;
        if (typeof next.value !== "string" && !(next.value instanceof Uint8Array)) throw new TypeError("Upload stream must yield strings or Uint8Array chunks.");
        const bytes = typeof next.value === "string" ? new TextEncoder().encode(next.value) : next.value;
        for (let offset = 0; offset < bytes.length;) {
          const count = Math.min(partSize - used, bytes.length - offset);
          buffer.set(bytes.subarray(offset, offset + count), used);
          used += count; offset += count; sizeBytes += count;
          if (used === partSize) { await send(buffer); buffer = new Uint8Array(partSize); used = 0; }
        }
      }
      if (used || !partNumber) await send(buffer.subarray(0, used));
      await Promise.all(active);
      if (failure) throw failure;
      parts.sort((a, b) => a.partNumber - b.partNumber);
      // The size reaches the server only through this call, so it gets its own, longer deadline (busy replies waited out).
      await requestSessionCall(`${sessionPath}/files/complete`, jsonRequest("POST", { fileId: descriptor.id, sizeBytes, parts }),
        { ...transferOptions, timeoutMs: STREAM_FINAL_COMPLETE_TIMEOUT_MS }, false, Number.POSITIVE_INFINITY);
      transferCompleted = true;
      return await waitUploadSession(sessionPath, transferOptions);
    } catch (error) {
      stopped.abort(error);
      close();
      await Promise.all(active);
      // A stream declares no size, so the server's reconciler can never finish it: close it (best effort) and name the
      // session on the error.
      if (sessionPath && !transferCompleted) {
        await request(`${sessionPath}/abort`, { method: "POST" }, { timeoutMs: 10_000 }).catch(() => {});
        withSessionId(error, sessionPath);
      }
      throw error;
    } finally { close(); observable.off?.("error", onSourceError); signal.removeEventListener("abort", close); bound.dispose(); }
  }

  /**
   * PUT to a presigned storage URL: no API credentials, its own long deadline. The deadline grows with the body (16 KB/s
   * floor) so a large part sharing a slow uplink with the other transfers still finishes.
   */
  async function putToStorage(url: string, body: Blob, contentType: string | undefined, options: UploadOptions): Promise<string | null> {
    const bound = deadline(positiveDuration(options.timeoutMs ?? 30 * 60_000, "timeoutMs") + Math.ceil(body.size / 16), options.signal);
    try {
      for (let attempt = 0; ; attempt++) {
        let response: Response;
        try { response = await fetchImpl(url, {
          method: "PUT",
          body,
          credentials: "omit",
          // A presigned target is final: a redirect would re-send the bytes somewhere else.
          redirect: "error",
          headers: contentType ? { "Content-Type": contentType } : undefined,
          signal: bound.signal,
        }); } catch (error) {
          if (attempt >= 2 || bound.signal.aborted) throw error;
          await sleep(250 * 2 ** attempt, bound.signal);
          continue;
        }
        if (attempt < 2 && [408, 429, 500, 502, 503, 504].includes(response.status)) {
          await response.body?.cancel().catch(() => {});
          await sleep(250 * 2 ** attempt, bound.signal);
          continue;
        }
        if (!response.ok) throw new DocSlurpApiError(publicHttpError(response.status), response.status, await response.text().catch(() => ""));
        await response.body?.cancel().catch(() => {});
        return response.headers.get("etag");
      }
    } catch (error) {
      if (bound.signal.aborted) throw bound.signal.reason;
      throw error;
    } finally {
      bound.dispose();
    }
  }

  /** True for failures worth another attempt: a timeout, a dropped connection, or a transient or expired-URL response. */
  function isTransientTransferError(error: unknown): boolean {
    if (error instanceof DocSlurpTimeoutError) return true;
    if (error instanceof DocSlurpApiError) return [403, 408, 429, 500, 502, 503, 504].includes(error.status);
    return error instanceof TypeError;
  }

  /**
   * Creates a direct-upload session with an Idempotency-Key. A request that timed out or lost its connection is sent again with the
   * same key, so the server returns the session the first attempt made instead of creating (and charging for) another.
   */
  async function postUploadSession<T>(path: string, body: unknown, options: UploadOptions, key: string): Promise<T> {
    const init = jsonRequest("POST", body);
    const headers = new Headers(init.headers);
    headers.set("Idempotency-Key", key);
    // The server answers a coded 409 while the first request with this key is still being processed (a retry that raced it). The
    // session it makes is the one this call wants, so wait and send the same key again until the request timeout, instead of
    // failing and orphaning that session.
    const giveUpAt = Date.now() + (options.timeoutMs ?? defaultTimeoutMs);
    let inFlight = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await request<T>(path, { ...init, headers }, options, true);
      } catch (error) {
        if (error instanceof DocSlurpApiError && error.status === 409 && error.code === "idempotency_in_flight" && !options.signal?.aborted) {
          const wait = Math.min(2_000, 250 * 2 ** inFlight++);
          if (Date.now() + wait >= giveUpAt) throw error;
          await sleep(wait, options.signal ?? new AbortController().signal);
          attempt--; // Waiting on the first request is not one of the lost-response retries.
          continue;
        }
        // HTTP statuses were already retried by request(); only a lost response or a timeout needs the same key sent again.
        if (attempt >= 3 || options.signal?.aborted || !(error instanceof DocSlurpTimeoutError || error instanceof TypeError)) throw error;
        await sleep(250 * 2 ** attempt, options.signal ?? new AbortController().signal);
      }
    }
  }

  /** Storage PUTs in flight at once for one upload. */
  function transferConcurrencyFor(options: UploadOptions): number {
    const value = options.transferConcurrency ?? 6;
    if (!Number.isInteger(value) || value < 1 || value > 32) throw new RangeError("transferConcurrency must be an integer from 1 to 32.");
    return value;
  }

  /** At most `limit` tasks run at once; the rest start in the order they were queued. */
  function transferSlots(limit: number): TransferSlot {
    let active = 0;
    const waiting: Array<() => void> = [];
    return async (task) => {
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      else active++;
      try { return await task(); }
      finally {
        const next = waiting.shift();
        if (next) next(); else active--;
      }
    };
  }

  /**
   * Sends one file's bytes through the shared transfer slots: the single PUT, or every missing part in parallel. When a PUT fails
   * after its own retries, no new part starts, the parts in flight finish, and the session is read again: storage knows which
   * parts arrived, so the transfer resumes from the server's pendingParts (with fresh signed URLs) instead of restarting.
   */
  /** Every pending part's URL: the ones the session described, and the rest signed through parts/sign (100 per call). */
  async function partUrls(sessionPath: string, descriptor: DirectUploadDescriptor, options: UploadOptions): Promise<Map<number, string>> {
    const urls = new Map<number, string>();
    const unsigned: number[] = [];
    for (const part of descriptor.pendingParts ?? []) {
      if (part.url) urls.set(part.partNumber, part.url); else unsigned.push(part.partNumber);
    }
    for (let start = 0; start < unsigned.length; start += 100) {
      const signed = await requestSessionCall<{ parts: Array<{ partNumber: number; url: string }> }>(
        `${sessionPath}/files/${encodeURIComponent(descriptor.id)}/parts/sign`, jsonRequest("POST", { partNumbers: unsigned.slice(start, start + 100) }), options);
      for (const part of signed.parts) urls.set(part.partNumber, part.url);
    }
    for (const partNumber of unsigned) if (!urls.has(partNumber)) throw new Error(`No upload URL for part ${partNumber}`);
    return urls;
  }

  async function transferFile(sessionPath: string, first: DirectUploadDescriptor, blob: Blob, options: UploadOptions, slot: TransferSlot): Promise<void> {
    // A file the server rejected is final: nothing to send (it carries no upload target).
    if (first.status === REJECTED_FILE_STATUS) return;
    let descriptor = first;
    for (let round = 0; ; round++) {
      try {
        if (descriptor.mode === "single") {
          const single = descriptor;
          await slot(() => putToStorage(single.putUrl ?? "", blob, single.mimeType, options));
          return;
        }
        const urls = await partUrls(sessionPath, descriptor, options);
        const partSize = descriptor.partSize;
        let failed: { error: unknown } | undefined;
        await Promise.all((descriptor.pendingParts ?? []).map((part) => slot(async () => {
          if (failed) return;
          const start = (part.partNumber - 1) * (partSize ?? part.sizeBytes);
          try { await putToStorage(urls.get(part.partNumber)!, blob.slice(start, start + part.sizeBytes), undefined, options); }
          catch (error) { failed ??= { error }; }
        })));
        if (failed) throw failed.error;
        return;
      } catch (error) {
        if (round >= 2 || options.signal?.aborted || !isTransientTransferError(error)) throw error;
        let session: UploadSession;
        try {
          await sleep(250 * 2 ** round, options.signal ?? new AbortController().signal);
          // Only this file: a large session's full read inspects far fewer objects.
          session = await requestSessionCall<UploadSession>(`${sessionPath}?fileId=${encodeURIComponent(descriptor.id)}`, {}, options, true);
        } catch { throw error; }
        // The refreshed targets must belong to the same file the local bytes were matched to.
        const refreshed = refreshedDescriptor(askedDescriptors(session.files, [descriptor.id]), descriptor);
        if (!refreshed) throw error;
        if (refreshed.status === "completed" || refreshed.status === REJECTED_FILE_STATUS) return;
        if (refreshed.status === "failed" || refreshed.status === "aborted") throw new Error(`Upload of ${descriptor.filename} ${refreshed.status}`);
        descriptor = refreshed;
      }
    }
  }

  /**
   * Files a large session's read did not inspect (`inspected: false`): completed in batches (one call per 100), so
   * their stored objects decide. Returns the files whose bytes must still be sent, freshly described by ONE `fileId`
   * read per batch. Only `upload_object_missing` and `upload_parts_incomplete` mean "send the bytes"; any other
   * failure is thrown (a coded busy reply too: it is never taken for a missing object).
   */
  async function settleUninspected(sessionPath: string, uninspected: DirectUploadDescriptor[], options: UploadOptions): Promise<Map<string, DirectUploadDescriptor>> {
    const resend = new Map<string, DirectUploadDescriptor>();
    const signal = options.signal ?? new AbortController().signal;
    for (let start = 0; start < uninspected.length; start += UNINSPECTED_COMPLETE_BATCH) {
      const chunk = uninspected.slice(start, start + UNINSPECTED_COMPLETE_BATCH);
      const missing: string[] = [];
      // Files answered retryable (the server's hold budget ran out: `upload_session_busy`; storage briefly unavailable:
      // `upload_storage_unavailable`) go into the next batch, a few rounds with short waits.
      let pending = chunk;
      for (let round = 0; pending.length > 0; round++) {
        const retry: DirectUploadDescriptor[] = [];
        const settled = await completeUninspectedRound(sessionPath, pending, options);
        for (const file of pending) {
          const outcome = settled.get(file.id)!;
          if (outcome === "completed") continue;
          if (outcome === "missing") missing.push(file.id);
          else if (outcome === "retry") retry.push(file);
          else throw new Error(`Upload of ${file.filename} could not be completed (${outcome.code})`);
        }
        if (retry.length === 0) break;
        if (round >= UNINSPECTED_RETRY_ROUNDS) {
          // Still not finished: the session is busy, not broken. Answered as busy, so the upload keeps (and names) it.
          throw new DocSlurpApiError("Upload session is busy finalizing these files", 409,
            { error: { code: "upload_session_busy", message: `${retry.length} files were not finalized in time` } });
        }
        await sleep(UNINSPECTED_RETRY_DELAY_MS * 2 ** round, signal);
        pending = retry;
      }
      if (!missing.length) continue;
      const query = missing.map((id) => `fileId=${encodeURIComponent(id)}`).join("&");
      const session = await requestSessionCall<UploadSession>(`${sessionPath}?${query}`, {}, options, true);
      if (["failed", "aborted", "expired"].includes(session.status)) throw new Error(`Upload session ${session.status}`);
      const described = askedDescriptors(session.files, missing);
      for (const id of missing) {
        const original = chunk.find((file) => file.id === id)!;
        const name = original.filename;
        const fresh = refreshedDescriptor(described, original);
        if (!fresh) throw new Error(`Upload session no longer has ${name}`);
        if (fresh.status === "completed" || fresh.status === REJECTED_FILE_STATUS) continue;
        if (fresh.status === "failed" || fresh.status === "aborted") throw new Error(`Upload of ${name} ${fresh.status}`);
        resend.set(id, fresh);
      }
    }
    return resend;
  }

  /**
   * One completion round for uninspected files: one batch call (or, on an older server without batches, one call per
   * file). Each file is `completed`, `missing` (send its bytes), `retry` (a retryable per-file answer, or a busy or
   * unavailable single-file call) or a failure with its code.
   */
  async function completeUninspectedRound(sessionPath: string, files: DirectUploadDescriptor[], options: UploadOptions): Promise<Map<string, "completed" | "missing" | "retry" | { code: string }>> {
    const outcomes = new Map<string, "completed" | "missing" | "retry" | { code: string }>();
    type Answered = Array<{ fileId?: string; status?: string; error?: { code?: string; message?: string; retryable?: boolean } }>;
    let answered: Answered | null = null;
    try {
      const answer = await requestSessionCall<{ files?: Answered }>(`${sessionPath}/files/complete`,
        jsonRequest("POST", { files: files.map((file) => ({ fileId: file.id })) }), options);
      if (!Array.isArray(answer.files)) throw new Error("Unexpected completion response");
      answered = answer.files;
    } catch (error) {
      if (!isLegacyCompletionRefusal(error)) throw error;
    }
    if (answered !== null) {
      const results = answered as Answered;
      assertUniqueRemoteIds(results.map((result) => result.fileId), "completion result");
      const sent = new Set(files.map((file) => file.id));
      if (results.some((result) => !sent.has(result.fileId ?? ""))) throw new Error("Upload completion result names a file this call did not send");
      const byId = new Map(results.map((result) => [result.fileId, result]));
      for (const file of files) {
        const result = byId.get(file.id);
        const code = result?.error?.code;
        outcomes.set(file.id, result?.status === "completed" || code === REJECTED_COMPLETION_CODE ? "completed"
          : code && RESEND_COMPLETION_CODES.has(code) ? "missing"
          : result?.error?.retryable ? "retry"
          : { code: code ?? "missing result" });
      }
      return outcomes;
    }
    // An older server without batch completion: one call per file, the same rules.
    for (const file of files) {
      try {
        await requestSessionCall(`${sessionPath}/files/complete`, jsonRequest("POST", { fileId: file.id }), options);
        outcomes.set(file.id, "completed");
      } catch (error) {
        if (isResendableCompletion(error)) outcomes.set(file.id, "missing");
        else if (isSessionBusyError(error) || (error instanceof DocSlurpApiError && error.status >= 500)) outcomes.set(file.id, "retry");
        else throw error;
      }
    }
    return outcomes;
  }

  /** The local file a session descriptor belongs to: by request index, then the client id, and only for older servers by name and size. */
  function sourceForDescriptor<T extends { name: string; blob: Blob }>(descriptor: DirectUploadDescriptor, sources: T[], claimed: Set<number>): { source: T; index: number } | undefined {
    const byIndex = typeof descriptor.index === "number" ? descriptor.index
      : descriptor.clientId != null && /^\d+$/.test(descriptor.clientId) ? Number(descriptor.clientId) : -1;
    const index = byIndex >= 0 ? byIndex : sources.findIndex((source, at) => !claimed.has(at) && source.name === descriptor.filename && source.blob.size === descriptor.sizeBytes);
    const source = sources[index];
    if (!source || claimed.has(index)) return undefined;
    claimed.add(index);
    return { source, index };
  }

  /** Transfer known-size files; the server reconciles storage and starts ingestion. */
  async function uploadDirect(args: {
    blobs: Blob[];
    names: string[];
    canonicalIds: Array<string | null>;
    paths: string[];
    metadata: UploadOptions | (UploadInput & UploadOptions);
    target: { newProject: boolean; project?: string };
  }, options: UploadOptions): Promise<UploadResponse> {
    const { metadata } = args;
    const concurrency = transferConcurrencyFor(options);
    const idempotencyKey = metadata.idempotencyKey ?? newIdempotencyKey();
    const session = await postUploadSession<UploadSession>(`${intakeBase(options)}/direct/sessions`, {
      ...extractFields(options),
      ...(metadata.orgId ? { orgId: metadata.orgId } : {}),
      ...(metadata.tags ? { tags: metadata.tags } : {}),
      ...(metadata.indexingMode ? { indexingMode: metadata.indexingMode } : {}),
      ...pipelineFields(metadata),
      ...(args.target.project ? { project: args.target.project } : {}),
      ...(args.target.newProject ? { newProject: true } : {}),
      ...(metadata.templateKey ? { templateKey: metadata.templateKey } : {}),
      files: args.blobs.map((blob, index) => ({
        // The request index doubles as the client id: the server sanitizes filenames, so the reply is matched by index.
        clientId: String(index),
        filename: args.names[index],
        mimeType: blob.type || "application/octet-stream",
        sizeBytes: blob.size,
        ...(args.canonicalIds[index] ? { canonicalId: args.canonicalIds[index] } : {}),
        ...(args.paths[index] ? { path: args.paths[index] } : {}),
      })),
    }, options, idempotencyKey);
    const sessionPath = `/v1/uploads/direct/sessions/${encodeURIComponent(session.sessionId)}`;
    const sources = args.blobs.map((blob, index) => ({ blob, name: args.names[index]! }));
    const claimed = new Set<number>();
    // Files the server left out come back by request index; report them under the names the caller gave.
    const leftOut = (session.rejected ?? []).map((rejection) => ({
      ...rejection,
      filename: typeof rejection.index === "number" ? args.names[rejection.index] ?? rejection.filename : rejection.filename,
    }));
    try {
      // Match every descriptor before sending anything, so an unknown or repeated file fails the upload before any bytes move.
      assertUniqueRemoteIds(session.files.map((descriptor) => descriptor.id), "session");
      const work = session.files.map((descriptor) => {
        const match = sourceForDescriptor(descriptor, sources, claimed);
        if (!match) throw new Error(`Direct upload session returned a file this upload did not send: ${descriptor.filename}`);
        return { descriptor, blob: match.source.blob };
      });
      const resend = await settleUninspected(sessionPath, work.filter((item) => item.descriptor.inspected === false).map((item) => item.descriptor), options);
      // Every file and part shares one set of slots. The first file that fails for good stops the others.
      const stop = new AbortController();
      const transferOptions = { ...options, signal: options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal };
      const slot = transferSlots(concurrency);
      let failure: { error: unknown } | undefined;
      await Promise.all(work.map(({ descriptor, blob }) => {
        const target = descriptor.inspected === false ? resend.get(descriptor.id) : descriptor;
        if (!target) return undefined;
        return transferFile(sessionPath, target, blob, transferOptions, slot).catch((error) => {
          if (!failure) { failure = { error }; stop.abort(error); }
        });
      }));
      // The caller's cancel wins over the error it caused.
      options.signal?.throwIfAborted();
      if (failure) throw failure.error;
    } catch (error) {
      // No final complete is sent here (the reconciler finalizes known sizes). A session that stayed busy (or rate
      // limited) past our deadline is left open for the server's reconciler, which finishes the files whose bytes
      // arrived: aborting it would discard them. Any other failure closes the session (best effort). Either way the
      // error names the session.
      if (!isSessionBusyError(error)) await request(`${sessionPath}/abort`, { method: "POST" }, { timeoutMs: 10_000 }).catch(() => {});
      throw withSessionId(error, sessionPath);
    }
    // Once bytes have arrived, a status failure must not cancel accepted ingestion.
    const result = await waitUploadSession(sessionPath, options);
    return leftOut.length ? { ...result, rejected: [...leftOut, ...(result.rejected ?? [])] } : result;
  }

  return {
    getRun,
    getRunProgress,
    streamProgress,
    streamRun,
    streamActivity,
    waitForRun,

    /** Your organization's queued, in-progress and recently completed work, pages per minute and ETA bucket; null when unavailable. */
    async getActivitySummary(options?: RequestOptions): Promise<ActivitySummary | null> {
      return (await request<{ summary?: ActivitySummary | null }>("/v1/runs/activity/summary", {}, options, true)).summary ?? null;
    },

    /** One page of run history (highest priority, then newest first). Follow `nextCursor` for the rest. */
    listRunsPage,

    /** Every run, page by page. */
    iterateRuns,

    /** All of the caller's runs, newest first; throws DocSlurpTruncatedError past `maxItems` (default 10,000) rather than returning a cut-off list. */
    async listRuns(options?: RequestOptions & { maxItems?: number }): Promise<ProjectRun[]> {
      return await collectPages(iterateRuns({}, options), options?.maxItems);
    },

    getJob,
    streamJob,

    /** Applies project settings. Re-index-queuing changes return the queued `job`. */
    updateProject(id: string | undefined, input: UpdateProjectInput, requestOptions?: RequestOptions): Promise<ProjectUpdateResponse> {
      return request<ProjectUpdateResponse>(wsPath(id), jsonRequest("PATCH", input), requestOptions);
    },
    /** Impact and cost of an {@link UpdateProjectInput}, without applying it. */
    updateProjectEstimate(id: string | undefined, input: UpdateProjectInput, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt(`${wsPath(id)}/estimate`, input, requestOptions);
    },
    /**
     * Applies index-identity setting changes ({@link INDEX_IDENTITY_SETTINGS}) and re-indexes the project's existing
     * documents in one step; with no `pipeline`, rebuilds the index under the current settings. Spends credits: price it
     * with {@link reindexProjectEstimate} and pass its `signature` as `confirmEstimate`. Server keys need `projects:manage`.
     */
    reindexProject(id: string | undefined, input: ReindexProjectInput = {}, requestOptions?: RequestOptions): Promise<ReindexProjectResponse> {
      return request<ReindexProjectResponse>(`${wsPath(id)}/reindex`, jsonRequest("POST", input as JsonObject), requestOptions);
    },
    /** What {@link reindexProject} would do and cost (`lockedSettings`, `signature`), without changing anything. */
    reindexProjectEstimate(id: string | undefined, input: ReindexProjectInput = {}, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt(`${wsPath(id)}/reindex/estimate`, input as JsonObject, requestOptions);
    },
    /**
     * Changes a project's retrieval defaults, ranking controls and chat settings (omitted fields keep their
     * values) and returns the stored settings. API keys must be server keys with `projects:manage`, and the key
     * owner must be able to edit the project.
     */
    updateSearchSettings(id: string | undefined, input: JsonObject, requestOptions?: RequestOptions): Promise<ProjectSearchSettingsResponse> {
      return request<ProjectSearchSettingsResponse>(`${wsPath(id)}/search-settings`, jsonRequest("PATCH", input), requestOptions);
    },
    /** Impact of an `updateSearchSettings` body, without applying it. Same access as the mutation. */
    updateSearchSettingsEstimate(id: string | undefined, input: JsonObject, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt(`${wsPath(id)}/search-settings/estimate`, input, requestOptions);
    },
    /**
     * Re-runs a run's documents as new versions (all stages, `stageFrom` on, or only `stages`). Server keys need
     * `ingest`. Re-extracts files whose bytes did not change, which a re-upload would not (identical bytes reuse
     * the earlier extraction). Spends credits; price it with {@link reprocessEstimate}.
     */
    async reprocessRun(runId: string, input: ReprocessRunInput = {}, requestOptions?: RequestOptions): Promise<ReprocessRunResult> {
      const { idempotencyKey, ...options } = input;
      const body = await request<ProjectRun & { run?: ProjectRun; job?: JobStatus; warnings?: string[] }>(
        `/v1/runs/${encodeURIComponent(runId)}/reprocess`, withIdempotencyKey(jsonRequest("POST", options), idempotencyKey), requestOptions,
      );
      // A deferred start answers { run, warnings, job }; a started one answers the run itself plus job.
      if (body.run) return { run: body.run, job: body.job, warnings: body.warnings ?? [] };
      const { job, warnings: _warnings, ...run } = body;
      return { run: run as ProjectRun, job, warnings: [] };
    },
    /** What {@link reprocessRun} would cost, without starting it. Server keys need `ingest`. */
    reprocessEstimate(runId: string, input: JsonObject | ReprocessRunInput = {}, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt(`/v1/runs/${encodeURIComponent(runId)}/reprocess/estimate`, input, requestOptions);
    },
    /** Cost of fully indexing one document (`{ documentId }`) or a project (`{ project?, documentIds? }`). */
    fullIndexEstimate(input: { documentId: string; speedBoost?: boolean } | { project?: string; documentIds?: string[]; speedBoost?: boolean } = {}, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      rejectLegacyProjectOptions(input);
      if ("documentId" in input) return estimateAt(`/v1/documents/${encodeURIComponent(input.documentId)}/full-index/estimate`, { speedBoost: input.speedBoost }, requestOptions);
      return estimateAt(`${wsPath(input.project)}/full-index/estimate`, { documentIds: input.documentIds, speedBoost: input.speedBoost }, requestOptions);
    },
    rebuildGraphEstimate(input: { project?: string } & JsonObject = {}, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      rejectLegacyProjectOptions(input);
      const { project, ...body } = input;
      return estimateAt(`${wsPath(typeof project === "string" ? project : undefined)}/graph/jobs/estimate`, body, requestOptions);
    },
    /**
     * Summary tree backfill: what building trees for the project's existing documents would cover and cost, the
     * active job and the last one. Computed from stored counts; no model is called.
     */
    getSummaryTreeBackfill(input: { project?: string } = {}, requestOptions?: RequestOptions): Promise<ProjectSummaryTreeBackfill> {
      return request<ProjectSummaryTreeBackfill>(`${wsPath(input.project)}/summary-tree/backfill`, undefined, requestOptions);
    },
    /** The estimate {@link startSummaryTreeBackfill} would carry, without starting it. Server keys need `projects:manage`. */
    summaryTreeBackfillEstimate(input: { project?: string } = {}, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt(`${wsPath(input.project)}/summary-tree/backfill/estimate`, {}, requestOptions);
    },
    /**
     * Builds summary trees for the project's already indexed documents. `maxCostCents` is required: the job stops
     * before the model call that would pass it. One active job per project. Follow it with `getJob(job.id)` or
     * `streamJob(job.id)`. Server keys need `projects:manage`.
     */
    startSummaryTreeBackfill(input: { project?: string; maxCostCents: number }, requestOptions?: RequestOptions): Promise<SummaryTreeJob & { job: JobStatus }> {
      return request<SummaryTreeJob & { job: JobStatus }>(`${wsPath(input.project)}/summary-tree/backfill`, jsonRequest("POST", { maxCostCents: input.maxCostCents }), requestOptions);
    },
    getSummaryTreeBackfillJob(jobId: string, input: { project?: string } = {}, requestOptions?: RequestOptions): Promise<SummaryTreeJob> {
      return request<SummaryTreeJob>(`${wsPath(input.project)}/summary-tree/backfill/${encodeURIComponent(jobId)}`, undefined, requestOptions);
    },
    /** A queued or blocked job is cancelled at once; a running one stops before its next model call. What was built is kept. */
    cancelSummaryTreeBackfill(jobId: string, input: { project?: string } = {}, requestOptions?: RequestOptions): Promise<SummaryTreeJob> {
      return request<SummaryTreeJob>(`${wsPath(input.project)}/summary-tree/backfill/${encodeURIComponent(jobId)}/cancel`, jsonRequest("POST", {}), requestOptions);
    },
    /** Cost of an upload before sending any bytes. */
    uploadEstimate(input: UploadEstimateInput, requestOptions?: RequestOptions): Promise<EstimateResponse> {
      return estimateAt("/v1/uploads/estimate", inProject(input), requestOptions);
    },
    /**
     * `POST /v1/estimate`: the public quote for profiled files (no account needed): ingest credits, monthly hosting and
     * usage, neutral lines and ranges, the pricing version and until when it holds. Profile files locally with
     * `@docslurp/estimate`; only profiles are sent. Re-send with other `settings` to see the price move. Never a charge.
     */
    estimate(input: EstimateInput, requestOptions?: RequestOptions): Promise<EstimateQuote> {
      return request<EstimateQuote>("/v1/estimate", jsonRequest("POST", input as unknown as JsonObject), requestOptions);
    },
    /**
     * Sets how many versions of each document are kept (1–100; null clears the override).
     * Pass `project` for a project override, `orgId` for the organization default.
     */
    setRetention(target: { orgId: string } | { project?: string }, retainDocumentVersions: number | null, requestOptions?: RequestOptions): Promise<JsonObject> {
      rejectLegacyProjectOptions(target);
      if (retainDocumentVersions !== null && (!Number.isInteger(retainDocumentVersions) || retainDocumentVersions < 1 || retainDocumentVersions > 100)) {
        throw new RangeError("retainDocumentVersions must be an integer from 1 to 100 (or null to clear).");
      }
      const path = "orgId" in target ? `/v1/organizations/${encodeURIComponent(target.orgId)}` : wsPath(target.project);
      return request<JsonObject>(path, jsonRequest("PATCH", { retainDocumentVersions }), requestOptions);
    },

    getProjectState(id: string | undefined = clientProject, options: ProjectStateOptions = {}): Promise<ProjectState> {
      if (!id?.trim()) throw new Error("Set DOCSLURP_PROJECT or pass a project for project state.");
      const hours = options.recentWindowHours ?? 24;
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new RangeError("recentWindowHours must be an integer from 1 to 720");
      return request<ProjectState>(`/v1/projects/${encodeURIComponent(id)}/state?recentWindowHours=${hours}`, {}, options, true);
    },

    /**
     * Ingest report: pages, bytes, text layer, images, vision, searchability and
     * cost for the project (default project when none is configured), plus
     * the settings that shaped it and recommendations. No model call.
     */
    /** Re-runs a recommendation's affected files (up to 100) with the project's current settings. Server keys need `ingest`. */
    reprocessIngestRecommendation(id: string | undefined, input: IngestRecommendationInput, options?: RequestOptions): Promise<IngestRecommendationReprocessResult> {
      return request(`/v1/projects/${encodeURIComponent(id?.trim() || clientProject)}/ingest-report/reprocess`, jsonRequest("POST", input), options);
    },
    /** Applies a recommendation's own settings patch to the project. Server keys need `projects:manage`. */
    applyIngestRecommendation(id: string | undefined, input: IngestRecommendationInput, options?: RequestOptions): Promise<IngestRecommendationApplyResult> {
      return request(`/v1/projects/${encodeURIComponent(id?.trim() || clientProject)}/ingest-report/apply`, jsonRequest("POST", input), options);
    },
    getIngestReport(id: string | undefined = clientProject, options: IngestReportOptions = {}): Promise<IngestReport> {
      const params = new URLSearchParams();
      if (options.runId) params.set("runId", options.runId);
      if (options.documentIds?.length) {
        if (options.documentIds.length > 100) throw new RangeError("documentIds accepts at most 100 IDs");
        params.set("documentIds", options.documentIds.join(","));
      }
      const query = params.toString();
      return request<IngestReport>(`/v1/projects/${encodeURIComponent(id?.trim() || "default")}/ingest-report${query ? `?${query}` : ""}`, {}, options, true);
    },

    async listOrganizations(options?: RequestOptions): Promise<OrganizationRecord[]> {
      return (await request<{ organizations: OrganizationRecord[] }>("/v1/organizations", {}, options, true)).organizations;
    },
    getOrganization(orgId: string, options?: RequestOptions): Promise<OrganizationRecord> {
      return request<OrganizationRecord>(`/v1/organizations/${encodeURIComponent(orgId)}`, {}, options, true);
    },
    getOrganizationDetails(orgId: string, options?: RequestOptions): Promise<OrganizationDetails> {
      return request<OrganizationDetails>(`/v1/organizations/${encodeURIComponent(orgId)}/details`, {}, options, true);
    },
    getOrganizationAccess(orgId: string, options?: RequestOptions): Promise<OrganizationAccess> {
      return request<OrganizationAccess>(`/v1/organizations/${encodeURIComponent(orgId)}/access`, {}, options, true);
    },
    createOrganization(input: CreateOrganizationInput, options?: RequestOptions): Promise<OrganizationRecord> {
      return request<OrganizationRecord>("/v1/organizations", jsonRequest("POST", input), options);
    },
    updateOrganization(orgId: string, input: UpdateOrganizationInput, options?: RequestOptions): Promise<OrganizationDetails> {
      return request<OrganizationDetails>(`/v1/organizations/${encodeURIComponent(orgId)}`, jsonRequest("PATCH", input), options);
    },
    async listOrganizationMembers(orgId: string, options?: RequestOptions): Promise<OrganizationMember[]> {
      return (await request<{ memberships: OrganizationMember[] }>(`/v1/organizations/${encodeURIComponent(orgId)}/members`, {}, options, true)).memberships;
    },
    /** Emails an invite; the person joins by accepting it while signed in with that address. */
    inviteOrganizationMember(orgId: string, input: CreateOrganizationInviteInput, options?: RequestOptions): Promise<{ invite: OrganizationInvite; inviteUrl: string }> {
      return request<{ invite: OrganizationInvite; inviteUrl: string }>(`/v1/organizations/${encodeURIComponent(orgId)}/invites`, jsonRequest("POST", input), options);
    },
    async listOrganizationInvites(orgId: string, options?: RequestOptions): Promise<OrganizationInvite[]> {
      return (await request<{ invites: OrganizationInvite[] }>(`/v1/organizations/${encodeURIComponent(orgId)}/invites`, {}, options, true)).invites;
    },
    revokeOrganizationInvite(orgId: string, inviteId: string, options?: RequestOptions): Promise<OrganizationInvite> {
      return request<OrganizationInvite>(`/v1/organizations/${encodeURIComponent(orgId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }, options);
    },
    updateOrganizationMemberRole(orgId: string, memberUserId: string, role: OrganizationRole, options?: RequestOptions): Promise<OrganizationMembership> {
      return request<OrganizationMembership>(`/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberUserId)}`, jsonRequest("PATCH", { role }), options);
    },
    async removeOrganizationMember(orgId: string, memberUserId: string, options?: RequestOptions): Promise<void> {
      await request(`/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberUserId)}`, { method: "DELETE" }, options);
    },
    async leaveOrganization(orgId: string, options?: RequestOptions): Promise<void> {
      await request(`/v1/organizations/${encodeURIComponent(orgId)}/leave`, { method: "POST" }, options);
    },
    async listOrganizationApiKeys(orgId: string, options?: RequestOptions): Promise<OrganizationApiKey[]> {
      return (await request<{ keys: OrganizationApiKey[] }>(`/v1/organizations/${encodeURIComponent(orgId)}/api-keys`, {}, options, true)).keys;
    },
    revokeOrganizationApiKeys(orgId: string, options?: RequestOptions): Promise<{ keys: OrganizationApiKey[]; revokedCount: number }> {
      return request(`/v1/organizations/${encodeURIComponent(orgId)}/api-keys`, { method: "DELETE" }, options);
    },

    async chat(input: ChatInput, requestOptions?: RequestOptions): Promise<ChatResponse> {
      assertNoBackendModel(input);
      return request<ChatResponse>("/v1/chat", {
        body: JSON.stringify(inProject(input)),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }, requestOptions);
    },

    /**
     * Streamed grounded answer, as a streaming companion to chat(). Yields a
     * retrieval `status`, `delta` events with answer text as it is written,
     * the `message` (a full ChatResponse, whose answer is authoritative) and a
     * final `done` envelope. Throws if the stream ends before `done`, so a
     * truncated answer is never mistaken for success. Posts the question in the
     * body of POST /v1/chat/stream, so it never sits in a URL, proxy log or
     * browser history.
     */
    async *chatStream(input: ChatInput, requestOptions: RequestOptions = {}): AsyncGenerator<ChatStreamEvent> {
      assertNoBackendModel(input);
      const target = inProject(input);
      // The session grant goes in a header, never the URL or the body, as before.
      const { sessionToken, ...body } = target;
      const payload = JSON.stringify({ ...body, project: target.project ?? clientProject });
      let completed = false;
      const grant: Record<string, string> = sessionToken ? { "X-DocSlurp-Chat-Session-Token": sessionToken } : {};
      for await (const frame of streamEventsAt("/v1/chat/stream", requestOptions, grant, payload)) {
        if (frame.event === "status" || frame.event === "delta" || frame.event === "message" || frame.event === "done") {
          if (frame.event === "done") completed = true;
          yield { event: frame.event, data: frame.data } as ChatStreamEvent;
        }
      }
      if (!completed) throw new Error("DocSlurp chat stream ended before completion");
    },

    getDocument(documentId: string, requestOptions?: RequestOptions): Promise<DocumentViewerPayload> {
      return request<DocumentViewerPayload>(`/v1/documents/${encodeURIComponent(documentId)}`, {}, requestOptions, true);
    },

    /**
     * How each page of a document got its text: method (`text-layer`, `ocr`, `ocr-second-read`, `vision`, `transcription`,
     * `correction`, `kept-as-image`, `none`), pass, billed class, tags and quality signals. Labels only. Server keys need
     * `artifacts`. Page through with `after` (the previous `nextCursor`); `final: true` keeps each page's final record.
     */
    getDocumentPageExtracts(documentId: string, input: { after?: string; limit?: number; final?: boolean; run?: string } = {},
      requestOptions?: RequestOptions): Promise<DocumentPageExtracts> {
      const query = new URLSearchParams();
      if (input.after !== undefined) query.set("after", input.after);
      if (input.limit !== undefined) query.set("limit", String(input.limit));
      if (input.final !== undefined) query.set("final", String(input.final));
      if (input.run !== undefined) query.set("run", input.run);
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return request<DocumentPageExtracts>(`/v1/documents/${encodeURIComponent(documentId)}/page-extracts${suffix}`, {}, requestOptions, true);
    },

    /** The ingest version this deployment produces; a document whose `ingestVersion` is lower can be reprocessed to update it. */
    getIngestVersion(requestOptions?: RequestOptions): Promise<WorkspaceIngestVersion> {
      return request<WorkspaceIngestVersion>("/v1/ingest-version", {}, requestOptions, true);
    },

    /**
     * Finish extracting the figures a document's pass left out (a timed-out shard, a budget stop). Only queues the work: the
     * service runs it in a VM under its own caps (three attempts, one document per organization at a time). Server
     * keys need `ingest`. `status` is `queued`, `already-queued`, `not-resumable`, `capped` (attempts spent) or `off`
     * (the project's figures or resumes are off).
     */
    resumeDocumentFigures(documentId: string, requestOptions?: RequestOptions): Promise<FigureResumeRequest> {
      return request<FigureResumeRequest>(`/v1/documents/${encodeURIComponent(documentId)}/assets/resume`, jsonRequest("POST", {}), requestOptions);
    },

    /** Queue every document of a project whose figures a resume could finish, at most `limit` (1 to 100, default 100). */
    resumeProjectFigures(id: string | undefined, input: { limit?: number } = {}, requestOptions?: RequestOptions): Promise<ProjectFigureResumeRequest> {
      const limit = input.limit === undefined ? "" : `?limit=${encodeURIComponent(String(input.limit))}`;
      return request<ProjectFigureResumeRequest>(`/v1/projects/${encodeURIComponent(id?.trim() || clientProject)}/figures/resume${limit}`, jsonRequest("POST", {}), requestOptions);
    },

    /** One page of documents in a project (the client default unless one is passed), newest first. Follow `nextCursor` for the rest. */
    listDocumentsPage,

    /** Every document in a project, page by page. */
    iterateDocuments,


    /** All documents in a project, newest first; throws DocSlurpTruncatedError past `maxItems` (default 10,000) rather than returning a cut-off list. */
    async listDocuments(input: Omit<ListDocumentsInput, "cursor"> = {}, requestOptions?: RequestOptions): Promise<DocumentRecord[]> {
      rejectLegacyProjectOptions(input);
      rejectUncopyableIntakeSelection(input);
      const { maxItems, ...rest } = input;
      return await collectPages(iterateDocuments(rest, requestOptions), maxItems);
    },

    /** Every version of a document (newest first), including archived versions and purged tombstones. */
    async listDocumentVersions(documentId: string, requestOptions?: RequestOptions): Promise<DocumentVersionEntry[]> {
      const body = await request<{ versions: DocumentVersionEntry[] }>(`/v1/documents/${encodeURIComponent(documentId)}/versions`, {}, requestOptions, true);
      return body.versions;
    },

    /**
     * Delete a document and return the identities of the removed record.
     * Server keys need `ingest`; browser keys can't delete. 409 while a run is still processing the document.
     */
    deleteDocument(documentId: string, requestOptions?: RequestOptions): Promise<DeletedDocument> {
      return request<DeletedDocument>(`/v1/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" }, requestOptions);
    },
    /** Replaces a document's tags (no re-ingestion). Server keys need `ingest`. */
    setDocumentTags(documentId: string, tags: string[], requestOptions?: RequestOptions): Promise<{ documentId: string; tags: string[] }> {
      return request(`/v1/documents/${encodeURIComponent(documentId)}/tags`, jsonRequest("PUT", { tags }), requestOptions);
    },
    /**
     * Reprocesses, retags, deletes or exports many documents at once. Server keys need `ingest` (`artifacts` for
     * `export-artifacts`), and every document must be in a project the key can use (404 before any change otherwise).
     * The server takes at most BULK_DOCUMENTS_MAX (500) documents per request: `delete`, `apply-tags` and
     * `remove-tags` are sent in requests of that size and their results merged. A failure part-way throws
     * DocSlurpBulkDocumentsPartialError: `completed` holds what was done (a delete the server stopped part-way counts
     * the ids it reports deleted) and `remainingDocumentIds` what to retry, nothing else. `reprocess` and
     * `export-artifacts` over the limit throw RangeError before sending.
     */
    async bulkDocuments(input: BulkDocumentsInput, requestOptions?: RequestOptions): Promise<BulkDocumentsResult> {
      const { idempotencyKey, ...fields } = input;
      if (idempotencyKey !== undefined && input.action !== "reprocess") throw new TypeError("idempotencyKey applies to the reprocess action only");
      const send = (documentIds: string[]) => request<BulkDocumentsResult>(`/v1/documents/bulk`,
        withIdempotencyKey(jsonRequest("POST", { ...fields, documentIds }), idempotencyKey), requestOptions);
      if (input.documentIds.length <= BULK_DOCUMENTS_MAX) return send(input.documentIds);
      if (input.action === "reprocess" || input.action === "export-artifacts") {
        throw new RangeError(`${input.action} takes at most ${BULK_DOCUMENTS_MAX} documents per request; split the batch`);
      }
      const counted = input.action === "delete" ? "deleted" : "updated";
      let total = 0;
      const done: string[] = [];
      for (let start = 0; start < input.documentIds.length; start += BULK_DOCUMENTS_MAX) {
        const chunk = input.documentIds.slice(start, start + BULK_DOCUMENTS_MAX);
        try {
          const result = await send(chunk);
          total += typeof result[counted] === "number" ? (result[counted] as number) : 0;
          done.push(...chunk);
        } catch (error) {
          // The server deleted part of this request before it stopped (details.policy bulk_delete_partial): those ids
          // are done, and only its remaining ones (and the requests not sent) are left.
          const partial = serverPartialDelete(error);
          if (partial) {
            total += partial.deletedDocumentIds.length;
            done.push(...partial.deletedDocumentIds);
          }
          const remaining = [...(partial ? partial.remainingDocumentIds : chunk), ...input.documentIds.slice(start + BULK_DOCUMENTS_MAX)];
          throw new DocSlurpBulkDocumentsPartialError({ [counted]: total, documentIds: done }, remaining, error);
        }
      }
      return { [counted]: total, documentIds: done };
    },

    uploadUrls,
    /** @deprecated Use upload({ urls }) or uploadUrls(). */
    ingestUrls: uploadUrls,
    async listProjectTags(id: string = clientProject, options?: RequestOptions): Promise<Array<{ tag: string; documentCount: number }>> {
      return (await request<{ tags: Array<{ tag: string; documentCount: number }> }>(`/v1/projects/${encodeURIComponent(id)}/tags`, {}, options, true)).tags;
    },
    async listProjects(options?: RequestOptions): Promise<ProjectRecord[]> {
      return (await request<{ projects: ProjectRecord[] }>("/v1/projects", {}, options, true)).projects;
    },
    getProject(id: string, options?: RequestOptions): Promise<ProjectRecord> {
      return request(`/v1/projects/${encodeURIComponent(id)}`, {}, options, true);
    },
    /** Creates a direct-upload session. Sends an Idempotency-Key (yours, else a generated one) and retries a lost create with it. */
    createUploadSession(input: UploadSessionInput, options?: RequestOptions & { idempotencyKey?: string }): Promise<UploadSession> {
      rejectLegacyProjectOptions(input);
      rejectUncopyableIntakeSelection(input);
      input = { ...input };
      for (const file of input.files) rejectDirectFileSelection(file);
      assertClientCanonicalIds(canonicalIdsOf(input, undefined));
      return postUploadSession<UploadSession>("/v1/uploads/direct/sessions", { ...input, ...intakeTarget(input) }, options ?? {}, options?.idempotencyKey ?? newIdempotencyKey());
    },
    getUploadSession(sessionId: string, options?: RequestOptions): Promise<UploadSession> {
      return requestSessionCall(`/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}`, {}, options, true);
    },
    completeUploadFile(sessionId: string, input: CompleteUploadFileInput, options?: RequestOptions): Promise<{ ok: boolean }> {
      return requestSessionCall(`/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}/files/complete`, jsonRequest("POST", input), options);
    },
    /**
     * Completes many files of one session in batches of up to 100, one server call per batch. Good files complete and each
     * bad one is reported in `files` (never thrown); a session-level failure (not found, closed, busy) throws. Against a
     * server without batch support, falls back to one `completeUploadFile` call per file.
     */
    async completeUploadFiles(sessionId: string, files: CompleteUploadFileInput[], options?: RequestOptions): Promise<CompleteUploadFilesResult> {
      const path = `/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}/files/complete`;
      const results: UploadFileCompletion[] = [];
      let sessionComplete = false;
      let batched = true;
      try {
        for (let start = 0; start < files.length; start += UPLOAD_COMPLETE_BATCH_SIZE) {
          const chunk = files.slice(start, start + UPLOAD_COMPLETE_BATCH_SIZE);
          if (batched) {
            try {
              // A batch entry carries only what the server uses: storage's own part list is authoritative.
              const entries = chunk.map(({ fileId, etag, sizeBytes }) => ({ fileId, ...(etag !== undefined ? { etag } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}) }));
              const answer = await requestSessionCall<Partial<CompleteUploadFilesResult>>(path, jsonRequest("POST", { files: entries }), options);
              if (!Array.isArray(answer.files)) throw new Error("Unexpected completion response");
              // One result per file sent, each named once: anything else is not this batch's answer.
              assertUniqueRemoteIds(answer.files.map((file) => file.fileId), "completion result");
              const sent = new Set(chunk.map((file) => file.fileId));
              if (answer.files.some((file) => !sent.has(file.fileId))) throw new Error("Upload completion result names a file this call did not send");
              results.push(...answer.files);
              sessionComplete = Boolean(answer.sessionComplete);
              continue;
            } catch (error) {
              // Fall back only for an older server's refusal of the batch body, and only before anything was batched.
              if (start !== 0 || !isLegacyCompletionRefusal(error)) throw error;
              batched = false;
            }
          }
          for (const file of chunk) {
            try {
              await requestSessionCall(path, jsonRequest("POST", file), options);
              results.push({ fileId: file.fileId, status: "completed" });
            } catch (error) {
              // A busy, closed or unavailable session is the caller's to retry or abandon, not a per-file answer.
              if (!(error instanceof DocSlurpApiError) || ![400, 404, 409, 413, 415].includes(error.status) || error.code === "upload_session_busy") throw error;
              results.push({ fileId: file.fileId, status: "failed", error: legacyFileError(error) });
            }
          }
        }
      } catch (error) {
        // Keep what earlier batches completed: the caller repeats only the rest.
        if (error && typeof error === "object") (error as CompleteUploadFilesPartial).partialResults = completionResult([...results], sessionComplete);
        throw error;
      }
      return completionResult(results, sessionComplete);
    },
    signUploadParts(sessionId: string, fileId: string, partNumbers: number[], options?: RequestOptions): Promise<{ parts: Array<{ partNumber: number; url: string }> }> {
      return requestSessionCall(`/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}/parts/sign`, jsonRequest("POST", { partNumbers }), options);
    },
    completeUploadSession(sessionId: string, options?: RequestOptions): Promise<UploadResponse> {
      return requestSessionCall(`/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}/confirm`, { method: "POST" }, options);
    },
    abortUploadSession(sessionId: string, options?: RequestOptions): Promise<{ ok: boolean }> {
      return request(`/v1/uploads/direct/sessions/${encodeURIComponent(sessionId)}/abort`, { method: "POST" }, options);
    },

    search,
    searchStream,

    upload,

    extract,
    /** An extract's status, retention and download state. Throws DocSlurpApiError 410 (extract_expired) once it was deleted. */
    getExtract(extractId: string, options?: RequestOptions): Promise<ExtractRecord> {
      return request<{ extract: ExtractRecord }>(`/v1/extracts/${encodeURIComponent(extractId)}`, {}, options, true).then((body) => body.extract);
    },
    async listExtracts(options?: RequestOptions & { limit?: number }): Promise<ExtractRecord[]> {
      const query = options?.limit ? `?limit=${encodeURIComponent(String(options.limit))}` : "";
      return (await request<{ extracts: ExtractRecord[] }>(`/v1/extracts${query}`, {}, options, true)).extracts;
    },
    /** Delete an extract now: it expires immediately and its files and outputs are removed shortly after. */
    deleteExtract(extractId: string, options?: RequestOptions): Promise<{ extract: ExtractRecord }> {
      return request(`/v1/extracts/${encodeURIComponent(extractId)}`, { method: "DELETE" }, options);
    },
    /**
     * A two-minute signed URL for the extract's zip (server keys with `artifacts`). Fetch it without
     * DocSlurp credentials; ask again once it expires.
     */
    async getExtractDownloadUrl(extractId: string, options: RequestOptions = {}): Promise<string> {
      const headers = new Headers();
      if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
      if (SEND_CLIENT_TAG) headers.set(CLIENT_HEADER, CLIENT_TAG);
      const bound = deadline(positiveDuration(options.timeoutMs ?? defaultTimeoutMs, "timeoutMs"), options.signal);
      try {
        const response = await fetchImpl(`${apiUrl}/v1/extracts/${encodeURIComponent(extractId)}/download`, {
          headers, redirect: "manual", credentials: apiKey ? "omit" : "include", signal: bound.signal,
        });
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (response.status >= 300 && response.status < 400 && location) return location;
        throw new DocSlurpApiError(publicHttpError(response.status), response.status, null);
      } finally { bound.dispose(); }
    },

    /** Mints a sealed `X-DocSlurp-Capability` token a browser can use; needs a server key. */
    createCapability(input: CreateCapabilityInput = {}, requestOptions?: RequestOptions): Promise<{ token: string; expiresAt: string } & JsonObject> {
      rejectLegacyProjectOptions(input);
      // This endpoint explicitly projects plain protocol values below.
      rejectUncopyableIntakeSelection(input, true);
      for (const key of INTAKE_SELECTION_FIELDS) {
        if (key !== "projectIds" && key in input) throw new TypeError("Pass capability project selection in projectIds only.");
      }
      rejectUncopyableFields(input, ["policy", "ttlSeconds", "boundClientKeyId", "allowedOrigins"]);
      if (input.ttlSeconds !== undefined && (typeof input.ttlSeconds !== "number" || !Number.isFinite(input.ttlSeconds))) throw new TypeError("Capability ttlSeconds must be a finite number.");
      if (input.boundClientKeyId !== undefined && typeof input.boundClientKeyId !== "string") throw new TypeError("Capability boundClientKeyId must be a string.");
      const policy = input.policy;
      const policyFields = ["maxPagesPerQuery", "maxCreditsPerQuery", "maxPagesPerDay", "deadlineMs", "allowFullIndexRequest", "allowAgentDiscovery", "mapRouter"] as const;
      if (policy !== undefined) {
        if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new TypeError("Capability policy must be an object.");
        rejectUncopyableFields(policy, policyFields);
        for (const key of policyFields) {
          const value = policy[key];
          if (value === undefined) continue;
          const valid = key === "mapRouter" ? ["off", "auto", "always"].includes(value as string)
            : key === "allowFullIndexRequest" || key === "allowAgentDiscovery" ? typeof value === "boolean"
            : typeof value === "number" && Number.isFinite(value);
          if (!valid) throw new TypeError(`Capability policy ${key} has an invalid value type.`);
        }
      }
      // Build plain protocol values, so custom serialization cannot erase a
      // restriction and activate the server's broader omission defaults.
      const body = {
        projectIds: input.projectIds === undefined ? undefined : copyStringRestriction(input.projectIds, "projectIds"),
        policy: policy === undefined ? undefined : Object.fromEntries(policyFields.map(key => [key, policy[key]])),
        ttlSeconds: input.ttlSeconds,
        boundClientKeyId: input.boundClientKeyId,
        allowedOrigins: input.allowedOrigins === undefined ? undefined : copyStringRestriction(input.allowedOrigins, "allowedOrigins"),
      };
      return request("/v1/capabilities", jsonRequest("POST", body), requestOptions);
    },

    /** Indexes every unindexed page of a project (or the given documents) in the background. */
    fullIndex(input: { project?: string; documentIds?: string[]; speedBoost?: boolean } = {}, requestOptions?: RequestOptions): Promise<FullIndexResponse> {
      rejectLegacyProjectOptions(input);
      return request<FullIndexResponse>(`${wsPath(input.project)}/full-index`, jsonRequest("POST", { documentIds: input.documentIds, speedBoost: input.speedBoost }), requestOptions);
    },

    /** Indexes one document in full. */
    fullIndexDocument(documentId: string, requestOptions?: RequestOptions & { speedBoost?: boolean }): Promise<FullIndexResponse> {
      return request<FullIndexResponse>(`/v1/documents/${encodeURIComponent(documentId)}/full-index`, jsonRequest("POST", { speedBoost: requestOptions?.speedBoost }), requestOptions);
    },

    estimateIndexingMode,
    /** Alias of {@link estimateIndexingMode}. */
    setIndexingModeEstimate(mode: IndexingMode, input: { project?: string; speedBoost?: boolean } = {}, requestOptions?: RequestOptions) {
      return estimateIndexingMode(mode, input, requestOptions);
    },
  };
}

export type DocSlurpClient = ReturnType<typeof createDocSlurpClient>;

/** A fresh Idempotency-Key for one upload: the same key accompanies every attempt to create its session. */
function newIdempotencyKey(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Adds an Idempotency-Key header to a request when a key is given. */
function withIdempotencyKey(init: RequestInit, key: string | undefined): RequestInit {
  if (key === undefined) return init;
  return { ...init, headers: { ...(init.headers as Record<string, string>), "Idempotency-Key": key } };
}

function jsonRequest(method: string, body: unknown): RequestInit {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    rejectLegacyProjectOptions(body);
    rejectUncopyableIntakeSelection(body);
  }
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

function validateRunSnapshot(value: unknown, runId: string): RunProgressSnapshot {
  const object = (input: unknown): input is Record<string, unknown> => Boolean(input && typeof input === "object" && !Array.isArray(input));
  if (!object(value) || !object(value.run) || value.run.id !== runId || !["queued", "processing", "completed", "failed"].includes(String(value.run.status))
    || !Array.isArray(value.stages) || !Array.isArray(value.recentEvents) || !object(value.stats) || !object(value.artifacts)
    || !(value.temporal === null || object(value.temporal))) throw new Error("Invalid DocSlurp run progress snapshot");
  const numeric = (input: Record<string, unknown>, keys: string[]) => keys.every(key => typeof input[key] === "number" && Number.isFinite(input[key]));
  if (!numeric(value.run, ["pagesTotal", "pagesProcessed", "totalDocuments", "processedDocuments"])) throw new Error("Invalid DocSlurp run progress snapshot");
  if (value.progress !== undefined) {
    const progress = value.progress;
    if (!object(progress) || !["queued", "processing", "paused", "completed", "failed"].includes(String(progress.lifecycleStatus))
      || !object(progress.pageRollup) || !object(progress.usageTotals) || !object(progress.resourceTotals)
      || !Array.isArray(progress.stageRollups) || !Array.isArray(progress.phases)
      || !Number.isFinite(progress.pageRollup.completed) || !Number.isFinite(progress.pageRollup.total)
      || !Number.isFinite(progress.percentComplete)
      || !numeric(progress.usageTotals, ["inputTokens", "outputTokens", "costCents"])
      || !numeric(progress.resourceTotals, ["elapsedMs", "cpuUserMs", "cpuSystemMs", "cpuTotalMs", "rssDeltaBytes", "peakRssBytes"])) throw new Error("Invalid DocSlurp run progress snapshot");
  }
  return value as RunProgressSnapshot;
}

function runSnapshotTerminal(snapshot: RunProgressSnapshot): boolean {
  if (snapshot.run.controlState === "paused" || snapshot.progress?.lifecycleStatus === "paused") return false;
  return ["completed", "failed"].includes(snapshot.run.status) || ["cancelled", "dead-letter"].includes(snapshot.run.controlState ?? "");
}

export { buildDocumentPreviewPages } from "./document-pages.js";
export type { DocumentPreviewPage, ImageManifestRecord } from "./document-pages.js";

/** HTTP bodies may come from a proxy; never display their diagnostic text. */
function publicHttpError(status: number): string {
  if (status === 401) return "Please sign in again or check your API key.";
  if (status === 403) return "You don’t have access to this action. Ask your project administrator for help.";
  if (status === 402 || status === 503) return "This feature is temporarily unavailable. Please try again later.";
  if (status === 404) return "We couldn’t find what you’re looking for. It may have been moved or removed.";
  if (status === 413) return "This file is too large. Please choose a smaller file and try again.";
  if (status === 429) return "Please wait a moment before trying again.";
  if (status >= 400 && status < 500) return "Please check your request and try again.";
  return "We couldn’t complete that request. Please try again in a moment.";
}

async function readErrorBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return text; }
}
export { textFirstMarkdown } from "./text-first.js";
