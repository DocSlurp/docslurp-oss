import {
  defaultGraphConfig,
  graphConfigFingerprint,
  resolveAllowedPipelineTextModel,
  type GraphConfig,
} from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import type { CommandRunner } from "../tools/runner.js";
import { type ArtifactStore, keyFromStorageUri } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { extractDocumentGraph, type GraphChunk } from "../graph/extract.js";
import type { EmbeddingArtifact } from "./embedding-runtime.js";
import { indexableDocuments } from "../pipeline/pii-gate.js";
import { allowHostedCall, openRouterTextCall } from "../lib/privacy-guard.js";
import { textFallbackCost, textModelApiKey, textUsageLabels } from "../lib/text-model-route.js";
import { chargeFeatureForTextRead, textReadPages } from "../pipeline/feature-charges.js";
import { runBounded } from "../lib/bounded-concurrency.js";

/** Touched graph nodes are written to the project's keyword index once this many have accumulated. */
const KG_SEARCH_FLUSH_NODES = 2_000;

/**
 * Builds the project knowledge graph progressively: each document is
 * extracted and merged into the project graph as soon as it is read, so the
 * graph grows while a large run is still going. Communities are re-clustered
 * across the whole project once the run's documents are in.
 */
export class GraphEnrichStage implements Stage {
  readonly name = "graph-enrich";

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly config: Config,
  ) {}

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    const pipeline = state.run.pipeline;
    if (!pipeline.graphRag && !pipeline.entityIndex && !pipeline.graphCommunitySummaries) return;
    if (!state.run.projectId) return;

    // Unbound states (unit tests) have no graph to write: heuristics and the artifact only.
    const graphStore = state.store?.graph ?? null;
    const graphModel = resolveAllowedPipelineTextModel(pipeline, "graph-extraction", this.config.textGenerationModel);
    const communityModel = resolveAllowedPipelineTextModel(pipeline, "community-summary", this.config.textGenerationModel);
    const graphConfig: GraphConfig = { ...defaultGraphConfig, ...(pipeline.graph ?? {}) };
    const configHash = graphConfigFingerprint(graphConfig, graphModel);
    // Graph extraction and community summaries fall back to heuristics without
    // a key, so a privacy block withholds the key instead of failing the stage.
    const documentIds = indexableDocuments(state).map((document) => document.id);
    const graphApiKey = pipeline.graphRag
      && textModelApiKey(this.config.openRouterApiKey, graphModel)
      && await allowHostedCall(state, openRouterTextCall("graph-extraction", graphModel), documentIds)
      ? textModelApiKey(this.config.openRouterApiKey, graphModel)
      : undefined;
    const includeCommunitySummaries = pipeline.graphRag || pipeline.graphCommunitySummaries;
    const communityApiKey = includeCommunitySummaries
      && textModelApiKey(this.config.openRouterApiKey, communityModel)
      && await allowHostedCall(state, openRouterTextCall("community-summary", communityModel))
      ? textModelApiKey(this.config.openRouterApiKey, communityModel)
      : undefined;
    const scope = graphConfig.domain
      ?? (graphStore ? await graphStore.projectGraphScope({ orgId: state.run.orgId ?? null, projectId: state.run.projectId }) : "Project documents");

    const documents: Array<Record<string, unknown>> = [];
    let windows = 0;
    let llmDocuments = 0;
    let fallbackDocuments = 0;
    let nodes = 0;
    let edges = 0;
    const projectId = state.run.projectId;
    // The project's keyword index of graph entities: nodes the run's writes touched, reconciled in batches (one
    // table commit per batch, not per document) and once more after the last document.
    const kgScope = { orgId: state.run.orgId ?? null, projectId };
    const affectedNodes = new Set<string>();
    const flushKgSearch = async (force: boolean): Promise<void> => {
      if (!graphStore?.syncKgSearchNodes || affectedNodes.size === 0 || (!force && affectedNodes.size < KG_SEARCH_FLUSH_NODES)) return;
      const batch = [...affectedNodes];
      affectedNodes.clear();
      await graphStore.syncKgSearchNodes(kgScope, batch);
    };

    // A failed model extraction records a fallback hash, so it is not skipped here.
    const alreadyExtracted = graphStore
      ? await graphStore.documentsWithGraph(projectId, configHash, documentIds)
      : new Set<string>();
    const pending = indexableDocuments(state).filter((document) => !alreadyExtracted.has(document.id));
    // Documents are independent model calls; graph writes serialize on the project lock.
    await runBounded(pending.length, this.config.graphJobConcurrency ?? 4, async (index) => {
      const document = pending[index]!;
      const artifactUri = state.artifactLedger.readDocument(document.id, "embeddings");
      const key = artifactUri ? keyFromStorageUri(artifactUri, this.storage.bucket) : null;
      if (!key) return;
      // Reused embedding artifacts keep the source document's chunk IDs, while
      // reuse materializes new relational IDs. Graph mentions must point at the
      // current document's rows, just as project graph rebuilds do.
      const chunks: GraphChunk[] = graphStore
        ? await graphStore.loadDocumentGraphChunks(projectId, document.id)
        : ((await this.storage.getJson<EmbeddingArtifact>(key)).chunks ?? []).map((chunk) => ({
            id: chunk.id,
            text: chunk.text,
            pageNumber: chunk.pageNumber,
          }));

      const graph = await extractDocumentGraph({
        filename: document.filename,
        chunks,
        context: {
          config: graphConfig,
          scope,
          model: graphModel,
          apiKey: graphApiKey,
          useLlm: pipeline.graphRag,
          privacyMode: pipeline.privacyMode,
          textGeneration: pipeline.textGeneration,
          deploymentProfile: this.config.textGenerationProfile,
          signal,
          onUsage: (usage, details) => {
            state.usageLedger.record({
              ...textUsageLabels(graphModel),
              metric: "graphrag-extract",
              amount: usage.inputTokens + usage.outputTokens,
              unit: "token",
              costCents: usage.costCents ?? textFallbackCost({
                model: graphModel,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                costPer1kInputTokens: this.config.costPer1kInputTokens,
                costPer1kOutputTokens: this.config.costPer1kOutputTokens,
              }).costCents,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              metadata: {
                ...usage.metadata,
                projectId,
                documentId: document.id,
                depth: graphConfig.depth,
                ...details,
              },
            });
          },
        },
      });
      windows += graph.windows;
      if (graph.llmFailed) fallbackDocuments += 1;
      if (graph.source === "llm") llmDocuments += 1;
      if (graph.charsAttempted > 0) {
        // Pricing provider: the knowledge graph feature charge, once per document per run, when the model read the document.
        // Community summaries are included. The price follows the text the model read: every window it answered, even when no
        // answer parsed and the graph fell back to heuristics (the provider was paid to read them), the document's pages pro rata
        // on that share, and at least the pages of text read (3,500 characters a page). A graph no model answered for is free.
        chargeFeatureForTextRead(state, document, "knowledgeGraph", { chars: graph.charsAttempted, total: { chars: graph.charsTotal },
          textPages: chunks.length ? textReadPages(chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)) : undefined });
      }

      // Persist per document: search sees the graph grow during long runs.
      const written = graphStore
        ? await graphStore.replaceDocumentGraph({
            projectId,
            userId: state.run.userId,
            runId: state.run.id,
            documentId: document.id,
            configHash,
            graph,
          })
        : { nodes: graph.nodes.length, edges: graph.edges.length };
      nodes += written.nodes;
      edges += written.edges;
      for (const id of ("affectedNodeIds" in written ? written.affectedNodeIds : undefined) ?? []) affectedNodes.add(id);
      await flushKgSearch(false);
      documents.push({
        documentId: document.id,
        filename: document.filename,
        entities: graph.nodes.length,
        relationships: graph.edges.length,
        chunks: chunks.length,
        windows: graph.windows,
        charsRead: graph.charsRead,
        charsAttempted: graph.charsAttempted,
        charsTotal: graph.charsTotal,
        truncated: graph.truncated,
        source: graph.source,
        llmFailed: graph.llmFailed,
        durationMs: graph.durationMs,
      });
    });
    documents.sort((left, right) => String(left.documentId).localeCompare(String(right.documentId)));
    if (fallbackDocuments > 0) {
      // Searchable through the heuristic graph; a stage retry or a stale rebuild re-extracts these.
      console.warn(`[graph-enrich] run=${state.run.id} model=${graphModel} llm_fallback documents=${fallbackDocuments}/${pending.length}`);
    }

    await flushKgSearch(true);
    // A retry skipped documents an interrupted attempt may have written without indexing their nodes.
    if (graphStore?.syncKgSearchDocuments && alreadyExtracted.size > 0) {
      await graphStore.syncKgSearchDocuments(kgScope, [...alreadyExtracted]);
    }

    const includeCommunities = pipeline.graphRag || pipeline.graphCommunitySummaries;
    const communities = includeCommunities && graphStore
      ? await graphStore.refreshProjectCommunities({
          projectId: state.run.projectId,
          userId: state.run.userId,
          runId: state.run.id,
          orgId: state.run.orgId ?? null,
          context: {
            scope,
            model: communityModel,
            apiKey: communityApiKey,
            privacyMode: pipeline.privacyMode,
            textGeneration: pipeline.textGeneration,
            deploymentProfile: this.config.textGenerationProfile,
            signal,
            onUsage: (usage, details) => {
              state.usageLedger.record({
                ...textUsageLabels(communityModel),
                metric: "community-summary",
                amount: usage.inputTokens + usage.outputTokens,
                unit: "token",
                costCents: usage.costCents ?? textFallbackCost({
                  model: communityModel,
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  costPer1kInputTokens: this.config.costPer1kInputTokens,
                  costPer1kOutputTokens: this.config.costPer1kOutputTokens,
                }).costCents,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                metadata: { ...usage.metadata, projectId, ...details },
              });
            },
          },
        })
      : null;
    const artifactKey = `${runArtifactRoot(state.run, state.run.userId)}/graph/project-graph.json`;
    await this.storage.putJson(artifactKey, {
      config: graphConfig,
      configHash,
      scope,
      documents,
      communities,
    });
    state.artifacts["knowledge-graph"] = this.storage.uri(artifactKey);
    state.run.artifacts["knowledge-graph"] = this.storage.uri(artifactKey);

    const metadata = { projectId: state.run.projectId };
    state.pendingPerformance.push(
      { scope: "run", stageName: this.name, metric: "graph-node-count", value: nodes, unit: "node", tags: ["graph", "entity"], metadata },
      { scope: "run", stageName: this.name, metric: "graph-edge-count", value: edges, unit: "edge", tags: ["graph", "relationship"], metadata },
      { scope: "run", stageName: this.name, metric: "graph-llm-fallback-documents", value: fallbackDocuments, unit: "document", tags: ["graph", "llm"], metadata },
      { scope: "run", stageName: this.name, metric: "graph-community-count", value: communities?.communities ?? 0, unit: "community", tags: ["graph", "community"], metadata },
      {
        scope: "run",
        stageName: this.name,
        metric: "graph-extraction-windows",
        value: windows,
        unit: "window",
        tags: ["graph", "llm"],
        metadata: {
          ...metadata,
          depth: graphConfig.depth,
          llmDocuments,
          fallbackDocuments,
          documents: state.documents.length,
          customEntityTypes: graphConfig.entityTypes.length > 0,
          domain: Boolean(graphConfig.domain),
        },
      },
    );
  }
}
