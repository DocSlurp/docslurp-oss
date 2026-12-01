import type { Sql } from "postgres";
import type { CapacityLeaseStore } from "../media/capacity/types.js";
import type { MediaJournal } from "../media/types.js";
import { pipelineStageOrder, type PipelineRunStage } from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Stage } from "../pipeline/pipeline.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { EmbedStage } from "./embed.js";
import { ExtractHtmlStage } from "./extract-html.js";
import { ExtractMarkdownStage } from "./extract-markdown.js";
import { FormatDetectStage } from "./format-detect.js";
import { IndexStage } from "./index-vectors.js";
import { NormalizeStage } from "./normalize.js";
import { PdfToolingStage } from "./pdf-tooling.js";
import { RenderImagesStage } from "./render-images.js";
import { ClassifyRouteStage } from "./classify-route.js";
import { RoutePagesStage } from "./route-pages.js";
import { SplitPagesStage } from "./split-pages.js";
import { FormatToolingStage } from "./format-tooling.js";
import { ToCanonicalStage } from "./to-canonical.js";
import { StructuredExtractStage } from "./structured-extract.js";
import { VisionExtractStage } from "./vision-extract.js";
import { DocumentMapStage } from "./document-map.js";
import { PageIndexStage } from "./page-index.js";
import { DocumentSummaryStage } from "./document-summary.js";
import { PropositionIndexStage } from "./proposition-index.js";
import { QuarantineStage } from "./quarantine.js";
import { QuarantineReleaseStage, QuarantineScanStage } from "./quarantine-scan.js";
import { GraphEnrichStage } from "./graph-enrich.js";
import { PiiDetectStage } from "./pii-detect.js";
import { PageEmbedStage } from "./page-embed.js";
import { SummaryTreeStage } from "./summary-tree.js";
import { configurePageAreaSink, createPageAreaSink } from "../pipeline/page-area-sink.js";
import { setDeterministicVisualExtractor } from "../chart-export/types.js";
import { createVmDeterministicVisualExtractor } from "../chart-export/vm-extractor.js";

/** Placeholder until the deferred-indexing stage lands; only reachable when a project opts into that mode. */

export function createStages(args: {
  runner: CommandRunner;
  storage: ArtifactStore;
  config: Config;
  mediaJournal?: MediaJournal;
  capacityStore?: CapacityLeaseStore;
  /** Database client for the deferred-indexing stages. */
  sql?: Sql<Record<string, unknown>>;
  /** Store the rendered-area authorization reads the run and the balance from; required with `sql`. */
  store?: Parameters<typeof createPageAreaSink>[0];
}): Stage[] {
  // Rendered page areas raise the page's measured equivalents (db/page-equivalents.ts), from every raster cache instance.
  if (args.sql) {
    // Fail closed: a worker that can raise billing_pages from rendered areas must be able to authorize them.
    const store = args.store;
    if (!store) throw new Error("createStages: rendered page areas need a store to authorize measured pages");
    configurePageAreaSink(createPageAreaSink(store));
  }
  // Chart export's deterministic rungs: staged inputs go to the parser-VM guest through this worker's runner.
  setDeterministicVisualExtractor(createVmDeterministicVisualExtractor({ runner: args.runner, storage: args.storage }));
  const sourceCache = new PdfSourceCache(args.storage);
  const rasterCache = new PdfRasterCache(args.runner, args.storage, sourceCache);
  // The embed stage writes text rows through the index stage's write queue: one queue, one lease per table.
  const indexStage = new IndexStage(args.runner, args.storage, args.config);
  const stages: Record<PipelineRunStage, () => Stage> = {
    quarantine: () => new QuarantineStage(args.runner, args.storage, args.config),
    "format-detect": () => new FormatDetectStage(args.storage, args.runner, args.config),
    "to-canonical": () => new ToCanonicalStage(args.runner, args.storage),
    "format-tooling": () => new FormatToolingStage(args.runner, args.storage),
    normalize: () => new NormalizeStage(args.runner),
    "pdf-tooling": () => new PdfToolingStage(args.runner, args.storage),
    "split-pages": () => new SplitPagesStage(sourceCache, args.storage),
    "document-map": () => new DocumentMapStage(sourceCache, args.storage, args.runner, args.config),
    "page-embed": () => new PageEmbedStage(rasterCache, args.storage, () => {
      if (!args.sql) throw new Error("page-embed requires a database client");
      return args.sql;
    }),
    "render-images": () => new RenderImagesStage(rasterCache, args.storage, args.config),
    // Classify after initial canonical/format prep so downstream stages can honor playbook overrides.
    "classify-route": () => new ClassifyRouteStage(args.storage, args.runner),
    "route-pages": () => new RoutePagesStage(args.storage, args.config, sourceCache, args.runner),
    "extract-markdown": () => new ExtractMarkdownStage(args.runner, args.storage, args.config, sourceCache, args.mediaJournal, args.capacityStore),
    "extract-html": () => new ExtractHtmlStage(args.runner, args.storage, sourceCache),
    "pii-detect": () => new PiiDetectStage(args.runner, args.storage, args.config),
    "vision-extract": () => new VisionExtractStage(args.runner, args.storage, args.config, rasterCache),
    "document-summary": () => new DocumentSummaryStage(args.runner, args.storage, args.config),
    "structured-extract": () => new StructuredExtractStage(args.storage, args.config),
    embed: () => new EmbedStage(args.runner, args.storage, args.config, undefined, indexStage.indexDocumentText),
    "graph-enrich": () => new GraphEnrichStage(args.runner, args.storage, args.config),
    "page-index": () => new PageIndexStage(args.runner, args.storage, () => {
      if (!args.sql) throw new Error("page-index requires a database client");
      return args.sql;
    }),
    "proposition-index": () => new PropositionIndexStage(args.runner, args.storage, args.config),
    index: () => indexStage,
    "summary-tree": () => new SummaryTreeStage(args.runner, args.storage, args.config, () => {
      if (!args.sql) throw new Error("summary-tree requires a database client");
      return args.sql;
    }),
  };

  // Concurrent quarantine's internal stages (stages/quarantine-scan.ts): never in a plan's stage order; the workflow runs them
  // only for a run recorded with quarantineConcurrent (temporal/quarantine-concurrent.ts).
  return [
    ...pipelineStageOrder.map((stage) => stages[stage]()),
    new QuarantineScanStage(args.runner, args.storage, args.config),
    new QuarantineReleaseStage(args.storage, args.config),
  ];
}
