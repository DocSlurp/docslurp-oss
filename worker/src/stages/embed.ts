import { hasVmHtmlTableWork, TableCellRetention, withPreparedHtmlTables } from "../pipeline/html-table-vm.js";
import { embedHtmlTableSources, readTableCellsArtifact, reportUnknownGuest, tableCellsArtifactKey, tableCellsCacheActive, tableCellsGeneration, tableCellsGuestVersion, type TableCellsLookup } from "../pipeline/html-table-cells-cache.js";
import { recordDocumentMilestone } from "../pipeline/run-milestones.js";
import { createHash } from "node:crypto";

import { RunPolicyError } from "../lib/document-failure.js";
import { buildPricedAiUsageLedgerEvent, embeddingRequestConfig, pipelineVersionFeatures, withoutPiiPlaceholders, lexicalIndexKey, resolveChunkPreamble } from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import { adaptiveEmbeddingBatchSizeForStage } from "../pipeline/adaptive-tuning.js";
import { checkDedup, completeDocumentPages, emitDocumentPageProgress, hashContent, isCostCapExceeded, registerHash, runDocumentStage, runDocuments, runSpentCents } from "../pipeline/checkpoints.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { keyFromStorageUri } from "../tools/storage.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { setTimeout as delay } from "node:timers/promises";
import { deleteLanceDbRecords, lanceDbDocumentVectorRowIds } from "./lancedb-writer.js";
import type { DocumentTextIndexer } from "./index-vectors.js";
import { projectVectorLocation } from "./lancedb-location.js";
import { detectLanguage, detectScript, resolveEmbeddingModel, resolveVectorBackends } from "../embeddings/resolver.js";
import { chunkTokenBudget, embeddingInputTokenLimit } from "../embeddings/input-limits.js";
import {
  EMBEDDING_REUSE_KEY_VERSION,
  embeddingInputKey,
  embeddingVectorFingerprint,
  EmbeddingReuseLookup,
  type EmbeddingReuseRef,
  type ReusableEmbeddingArtifact,
} from "../embeddings/embedding-reuse.js";
import { buildCanonicalChunksFromDocument, type CanonicalChunk } from "../lib/canonical-document.js";
import { createConcurrencyLimiter, createSerialQueue, createThrottledWriter, runBounded, type ConcurrencyLimiter } from "../lib/bounded-concurrency.js";
import {
  buildChunksCooperative,
  contextualizeChunksForEmbedding,
  embedTextChunks,
  estimateTokens,
  type DocumentContext,
  extractTextForEmbedding,
  resolveLocalTransformersJsDtype,
  type EmbeddingArtifact
} from "./embedding-runtime.js";
import { indexableDocuments } from "../pipeline/pii-gate.js";

const DEFAULT_MAX_EMBED_WINDOW_PAGES = 100;
const DEFAULT_MAX_EMBED_WINDOW_CHUNKS = 128;

export class EmbedStage implements Stage {
  readonly name = "embed";

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly config: Config,
    private readonly deleteVectors: (uri: string, table: string, ids: readonly string[]) => Promise<void> = deleteLanceDbRecords,
    /** Writes a document's text rows to LanceDB ahead of its vectors (the index stage's write queue). */
    private readonly indexDocumentText?: DocumentTextIndexer
  ) {}

  /** Text writes in flight, by run and document: stopped when the document's embed ends, however it ends. */
  private readonly textIndexes = new Map<string, { stop(): Promise<void> }>();

  private stoppingTextIndex<T>(state: WorkflowState, work: (document: WorkflowState["documents"][number]) => Promise<T>) {
    return async (document: WorkflowState["documents"][number]): Promise<T> => {
      try {
        return await work(document);
      } finally {
        // A failed or skipped embed must not leave its text write polling, or stamp the key for a later attempt.
        await this.textIndexes.get(`${state.run.id}:${document.id}`)?.stop();
      }
    };
  }

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    if (!state.run.pipeline.embed) {
      // Extract only (no search index): no chunks, no embeddings, no index rows. Keyword search chunks the text and
      // writes text-only index rows, still with no embedding call.
      if (state.run.pipeline.indexKeyword) await this.runKeywordOnly(state, signal);
      return;
    }

    const vectorBackends = resolveVectorBackends(this.config, state.run.pipeline);

    // Documents blocked by the PII policy are terminal and never embedded.
    await runDocuments(indexableDocuments(state), state.docConcurrency, this.stoppingTextIndex(state, async (document) => {
      if (isCostCapExceeded(state)) {
        state.pendingPerformance.push({
          documentId: document.id,
          scope: "document",
          stageName: this.name,
          metric: "cost-cap-skip",
          value: 1,
          unit: "document",
          tags: ["cost", "cap"],
          metadata: { cap: state.run.pipeline.maxCostCents, totalCost: runSpentCents(state) }
        });
        return;
      }

      const artifactSlot = `${document.id}:embeddings`;

      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "embedding artifact ready",
        async () => {
          // A partial reprocess seeds the source version's embedding artifact
          // into this slot; read it before this run overwrites it.
          const priorEmbeddingsUri = state.artifactLedger.readDocument(document.id, "embeddings");
          const extracted = await extractTextForEmbedding(
            document,
            this.runner,
            this.storage,
            state.artifactLedger.readDocument(document.id, "markdown"),
            signal,
            state.artifactLedger.readDocument(document.id, "canonical-document")
          );

          if (extracted.schemaArtifact) {
            const schemaKey = `${runArtifactRoot(state.run, document.userId)}/json-schema/${document.id}.json`;
            await this.storage.putJson(schemaKey, extracted.schemaArtifact);
            state.artifactLedger.recordDocument(document.id, "json-schema", this.storage.uri(schemaKey));
          }

          const detectedScript = detectScript(extracted.text);
          const profile = resolveEmbeddingModel(this.config, state.run.pipeline);
          const tunedProfile = {
            ...profile,
            // Hosted vectors do not load an inference model into the worker.
            // Bound requests to 256 short chunks while avoiding local-model batch limits.
            batchSize: profile.runtime === "remote" ? 256 : adaptiveEmbeddingBatchSizeForStage(
              state, this.name, profile.batchSize,
            ),
          };
          const embeddingConfig = state.run.pipeline.embedding as typeof state.run.pipeline.embedding & {
            lateChunking?: boolean;
            lateChunkingWindow?: number;
          };
          // Chunks and their preamble are sized to the model's input window; the model truncates anything past it silently.
          const inputTokenLimit = embeddingInputTokenLimit(profile.modelUri);
          const chunkMaxTokens = chunkTokenBudget(profile.modelUri);
          const lateChunkingEnabled = embeddingConfig.lateChunking === true;
          const lateChunkingWindow = Math.max(1, embeddingConfig.lateChunkingWindow ?? 2);
          // The request settings every embedding call of this document ran with (`metadata.modelConfig`) and its level.
          const embeddingCallRecord = {
            modelConfig: embeddingRequestConfig({ ...tunedProfile, lateChunking: lateChunkingEnabled }, { inputTokenLimit }),
            modelClass: { embeddingProfile: tunedProfile.profile },
          };
          const reuseStore = state.store?.content;
          const reuseLookup = new EmbeddingReuseLookup({
            storage: this.storage,
            store: reuseStore,
            orgId: state.run.orgId,
            seedArtifactUris: [priorEmbeddingsUri],
          });
          const artifactKey = `${runArtifactRoot(state.run, document.userId)}/embeddings/${document.id}.json`;
          // structural: Document, Section and Pages with no model call; none: the chunk text alone.
          const preambleMode = resolveChunkPreamble(state.run.pipeline);
          const { chunkDrafts, contentHash } = await this.draftChunks({ state, document, extracted, chunkMaxTokens, signal });
          const existingUri = checkDedup(state, contentHash, artifactSlot);
          if (existingUri) {
            const artifactUri = await this.materializeChunksFromArtifact({
              state,
              document,
              artifactUri: existingUri,
              contentHash,
              chunkDrafts,
              extracted,
            });
            return {
              artifactUri,
              stats: { deduplicated: true }
            };
          }
          // Structural preambles: the Document, Section and Pages lines with an empty context, so no model call.
          const preambleContext: DocumentContext | undefined = preambleMode === "structural" ? { summary: "" } : undefined;
          const contextualized: Awaited<ReturnType<typeof contextualizeChunksForEmbedding>> = !preambleContext
            ? {
                chunks: chunkDrafts.map((chunk) => {
                  const rawText = chunk.text.trim();
                  return {
                    rawText,
                    contextPreamble: "",
                    text: rawText
                  };
                }),
                documentContext: "",
                usage: {
                  provider: "heuristic",
                  model: "disabled-contextual-chunk-preambles",
                  inputTokens: 0,
                  outputTokens: 0,
                  source: "heuristic"
                }
              }
            : await contextualizeChunksForEmbedding({
                textGeneration: state.run.pipeline.textGeneration,
                privacyMode: state.run.pipeline.privacyMode,
                documentTitle: document.filename,
                documentText: extracted.text,
                chunks: chunkDrafts.map((chunk) => ({
                  text: chunk.text,
                  headingPath: chunk.headingPath,
                  pageNumber: chunk.pageNumber,
                  pageNumbers: chunk.pageNumbers
                })),
                config: this.config,
                signal,
                documentContext: preambleContext,
                maxInputTokens: inputTokenLimit,
              });
          const embeddingInputs = buildLateChunkedEmbeddingInputs(
            contextualized.chunks.map((chunk) => chunk.text),
            lateChunkingEnabled,
            lateChunkingWindow,
            inputTokenLimit
          );
          const embedWindows = buildEmbeddingWindows(chunkDrafts, {
            maxPages: maxEmbedWindowPages(),
            maxChunks: maxEmbedWindowChunks(tunedProfile.runtime)
          });
          const completedPagesByWindow = embeddingPageCompletions(chunkDrafts, embedWindows);
          const vectorFingerprint = embeddingVectorFingerprint({
            ...tunedProfile,
            localDtype: tunedProfile.runtime === "local" ? resolveLocalTransformersJsDtype() : undefined,
          });
          const embeddingKeys = embeddingInputs.map((input) => embeddingInputKey(input, vectorFingerprint));
          const reusedVectors = await reuseLookup.findVectors(embeddingKeys);
          const pipelineVersion = createHash("sha256")
            .update(JSON.stringify(pipelineVersionFeatures(state.run.pipeline)))
            .digest("hex")
            .slice(0, 8);
          const publishBeforeEmbedding = process.env.DOCSLURP_EARLY_LEXICAL_CHUNKS === "on";
          const chunks = chunkDrafts.map((chunk, index) => {
            const contextualizedChunk = contextualized.chunks[index];
            const rawText = contextualizedChunk?.rawText ?? chunk.text;
            const text = contextualizedChunk?.text ?? rawText;
            return buildChunkRecord({
              state, document, extracted, chunk, index, rawText, text,
              contextPreamble: contextualizedChunk?.contextPreamble ?? "",
              contextualizationSource: contextualized.usage?.source ?? "heuristic",
              embeddingReuse: { key: embeddingKeys[index], reused: reusedVectors.has(embeddingKeys[index] ?? "") },
            });
          });

          let textIndex: { stop(): Promise<void> } | null = null;
          if (publishBeforeEmbedding) {
            // All source chunks are durable before the readiness marker. Vector
            // availability remains governed by the later index stage.
            await this.materializeChunks({ state, document, chunks, contentHash, pipelineVersion, vectorSpace: tunedProfile });
            if (earlyLexicalIndexEnabled()) textIndex = this.startTextIndex(state, document, chunks.length, tunedProfile, signal);
          }
          const freshVectors = new Map<string, number[]>();
          const embeddedVectors: number[][] = Array.from({ length: embeddingInputs.length });
          const providerUsage: Record<string, unknown>[] = new Array(embedWindows.length);
          let embeddedTotalTokens = 0;
          let embeddedChunkCount = 0;

          // Plan every window's provider inputs up front, in window order, so a
          // key repeated across windows is still sent once (by its first window).
          const scheduled = new Set<string>();
          const windowMisses = embedWindows.map((window) => {
            const missIndexes: number[] = [];
            for (const index of window.chunkIndexes) {
              const key = embeddingKeys[index]!;
              if (reusedVectors.has(key) || scheduled.has(key)) continue;
              scheduled.add(key);
              missIndexes.push(index);
            }
            return missIndexes;
          });
          // Hosted routes overlap requests: windows and their batches share one
          // pool of EMBED_BATCH_CONCURRENCY slots. In-process models stay serial.
          const batchConcurrency = tunedProfile.runtime === "remote" ? embedBatchConcurrency() : 1;
          const batchLimiter = createConcurrencyLimiter(batchConcurrency);
          // Usage lands in the ledger per batch; the DB checkpoint (and its
          // spend check) is coalesced off the request path, with a final write.
          const progress = state.store
            ? createThrottledWriter(() => state.store!.updateProgress(state), embedProgressIntervalMs())
            : undefined;
          // Once any batch or window fails (a reached cost cap, a refused spend
          // check, a provider error), batches still queued for a slot are not
          // sent: overshoot is bounded by the requests already in flight.
          let stopError: unknown;
          let stopped = false;
          const stop = (error: unknown) => {
            if (!stopped) {
              stopped = true;
              stopError = error;
            }
          };
          // Credit leases: when this run's unflushed usage would use up its
          // lease, checkpoint before sending more, so the lease is consumed and
          // renewed (or the run paused) at exhaustion rather than at the next
          // throttled write. One forced checkpoint is shared by every batch
          // waiting on it.
          let leaseFlush: Promise<void> | null = null;
          const beforeBatch = async () => {
            if (stopped) throw stopError;
            progress?.check();
            if (isCostCapExceeded(state)) throw new RunPolicyError("Embedding cost cap reached before sending an embedding batch");
            if (progress && state.store?.creditLeaseWouldExhaust(state)) {
              leaseFlush ??= progress.flush().finally(() => { leaseFlush = null; });
              await leaseFlush;
              if (stopped) throw stopError;
            }
          };
          // Every hosted batch runs through this pool, so a failed batch stops
          // queued siblings in other windows too, not just its own window.
          const stoppingLimiter: ConcurrencyLimiter = {
            limit: batchLimiter.limit,
            run: (task) => batchLimiter.run(task).catch((error: unknown) => {
              stop(error);
              throw error;
            }),
          };
          const windowDone: boolean[] = embedWindows.map(() => false);
          let committedWindows = 0;
          const commitInOrder = createSerialQueue();
          // Pages complete in window order: a page is done only when its last
          // window and every window before it have their vectors.
          const commitReadyWindows = () => commitInOrder(async () => {
            while (committedWindows < embedWindows.length && windowDone[committedWindows]) {
              const windowIndex = committedWindows++;
              const window = embedWindows[windowIndex]!;
              for (const chunkIndex of window.chunkIndexes) {
                const key = embeddingKeys[chunkIndex]!;
                embeddedVectors[chunkIndex] = reusedVectors.get(key) ?? freshVectors.get(key) ?? [];
              }
              await completeDocumentPages(
                state, document, this.name, completedPagesByWindow[windowIndex] ?? [],
                document.pageCount ?? window.endPage ?? 1,
              );
            }
          });

          const embedWindow = async (windowIndex: number) => {
            const window = embedWindows[windowIndex]!;
            const missIndexes = windowMisses[windowIndex]!;
            if (missIndexes.length > 0) {
              const embeddedWindow = await embedTextChunks({
                chunks: missIndexes.map((index) => embeddingInputs[index] ?? ""),
                profile: tunedProfile,
                config: this.config,
                privacyMode: state.run.pipeline.privacyMode,
                runner: this.runner,
                signal,
                batchConcurrency,
                batchLimiter: stoppingLimiter,
                beforeBatch,
                onRemoteUsage: async ({ inputTokens, chunks, served, nativeFailover, costCents: privateCostCents, costMetadata }) => {
                  // The host that answered: the native endpoint for an OpenRouter-routed Perplexity embedding, else the profile's own.
                  const provider = served?.provider ?? tunedProfile.provider;
                  const model = served?.model ?? tunedProfile.model;
                  // The provider-reported charge (OpenRouter) or the operator price (private routes); otherwise priced from tokens.
                  const priced = buildPricedAiUsageLedgerEvent({
                    provider, model,
                    metric: "embedding-tokens", inputTokens,
                    ...(privateCostCents !== undefined ? { costCents: privateCostCents, metadata: costMetadata } : {}),
                  }, { fallback: { costPer1kInputTokens: this.config.costPer1kInputTokens, costPer1kOutputTokens: 0 } });
                  state.usageLedger.record({
                    provider, model,
                    metric: "embedding-tokens", amount: inputTokens, unit: "token", logOutputTokens: false,
                    inputTokens, costCents: priced.costCents,
                    metadata: { ...priced.metadata, ...(served ? { transport: "native" } : nativeFailover ? { transport: "openrouter-failover" } : {}), documentId: document.id, runtime: "remote",
                      dimensions: tunedProfile.dimensions, chunks, tokenSource: "api", windowIndex, ...embeddingCallRecord },
                  });
                  // Throws a refused spend check from an earlier background write.
                  progress?.request();
                  if (isCostCapExceeded(state)) throw new RunPolicyError("Embedding cost cap reached after recording provider usage");
                },
                onBatchComplete: async (batchProgress) => {
                  await emitDocumentPageProgress(
                    state,
                    document,
                    this.name,
                    window.endPage ?? windowIndex + 1,
                    document.pageCount ?? window.endPage ?? embedWindows.length,
                    "processing",
                    {
                      unit: "embedding-batch",
                      windowIndex: windowIndex + 1,
                      windows: embedWindows.length,
                      completedChunks: batchProgress.completed,
                      totalChunks: batchProgress.total,
                      batchSize: batchProgress.batchSize,
                      durationMs: batchProgress.durationMs,
                      rssBytes: batchProgress.rssBytes
                    }
                  );
                }
              });

              missIndexes.forEach((index, localIndex) => {
                freshVectors.set(embeddingKeys[index]!, embeddedWindow.vectors[localIndex] ?? []);
              });
              embeddedChunkCount += missIndexes.length;
              embeddedTotalTokens += embeddedWindow.totalTokens ?? missIndexes.reduce(
                (sum, index) => sum + estimateTokens(embeddingInputs[index] ?? ""),
                0
              );
              providerUsage[windowIndex] = {
                windowIndex: windowIndex + 1,
                startPage: window.startPage,
                endPage: window.endPage,
                chunks: missIndexes.length,
                reusedChunks: window.chunkIndexes.length - missIndexes.length,
                usage: embeddedWindow.usage
              };
            } else {
              providerUsage[windowIndex] = {
                windowIndex: windowIndex + 1,
                startPage: window.startPage,
                endPage: window.endPage,
                chunks: 0,
                reusedChunks: window.chunkIndexes.length,
              };
            }
            windowDone[windowIndex] = true;
            await commitReadyWindows();
          };

          try {
            await runBounded(embedWindows.length, batchConcurrency, async (windowIndex) => {
              try {
                await embedWindow(windowIndex);
              } catch (error) {
                stop(error);
                throw error;
              }
            });
          } catch (error) {
            // Persist the usage of every batch that was sent before failing:
            // cancelled/interrupted activities rethrow without a checkpoint.
            await progress?.drain();
            throw error;
          }
          // Always leave a final checkpoint with every batch's usage.
          await progress?.flush();

          const reuseHits = embeddingKeys.filter((key) => reusedVectors.has(key)).length;
          const reuseMisses = embeddingKeys.length - reuseHits;
          console.log(
            `[embed-reuse] document=${document.id} hits=${reuseHits} misses=${reuseMisses} provider_inputs=${embeddedChunkCount}` +
            ` model=${tunedProfile.model} dimensions=${tunedProfile.dimensions}` +
            ` lookup_ms=${reuseLookup.stats.lookupMs} artifacts_loaded=${reuseLookup.stats.artifactsLoaded}`
          );

          const embedded = {
            vectors: embeddedVectors,
            usage: {
              windows: providerUsage,
              windowCount: embedWindows.length,
              maxWindowPages: maxEmbedWindowPages(),
              maxWindowChunks: maxEmbedWindowChunks(tunedProfile.runtime)
            },
            totalTokens: embeddedTotalTokens
          };

          if (embedded.vectors.length !== chunkDrafts.length) {
            throw new Error(
              `embedding vector count mismatch for ${document.id}: got ${chunkDrafts.length} chunks and ${embedded.vectors.length} vectors`
            );
          }
          if (embedded.vectors.some((vector) => !Array.isArray(vector))) {
            throw new Error(`embedding vector window assembly failed for ${document.id}`);
          }

          // The artifact records the profile's model and dimension; every vector written under it must have both.
          const badVector = embedded.vectors.findIndex((vector) => vector.length !== tunedProfile.dimensions);
          if (tunedProfile.dimensions > 0 && badVector >= 0) {
            throw new Error(
              `embedding dimension mismatch for ${document.id}: ${tunedProfile.model} is recorded as ${tunedProfile.dimensions} dimensions but vector ${badVector} has ${embedded.vectors[badVector]!.length}`
            );
          }

          chunks.forEach((chunk, index) => { chunk.vector = embedded.vectors[index] ?? []; });

          const estimatedTokens = chunks.reduce((sum, c) => sum + c.tokenEstimate, 0);
          const totalTokens = embedded.totalTokens ?? estimatedTokens;
          const tokenSource = tunedProfile.runtime === "remote" && embedded.totalTokens !== undefined ? "api" : "estimate";

          const key = artifactKey;
          const artifact: ReusableEmbeddingArtifact = {
            documentId: document.id,
            embedding: tunedProfile,
            vectorBackends,
            chunking: "semantic-heading-unicode-max-1800-chars-and-model-tokens",
            source: {
              mimeType: document.mimeType,
              filename: document.filename,
              extractor: extracted.extractor
            },
            chunks,
            usage: {
              estimatedTokens,
              tokenSource,
              providerUsage: embedded.usage,
              contextualizationUsage: contextualized.usage
            },
            runtime: {
              kind: tunedProfile.runtime === "remote" ? "ai-sdk" : "transformers.js",
              provider: tunedProfile.provider,
              batchSize: tunedProfile.batchSize
            },
            reuse: {
              keyVersion: EMBEDDING_REUSE_KEY_VERSION,
              fingerprint: vectorFingerprint,
              hits: reuseHits,
              misses: reuseMisses
            }
          };
          await this.storage.putJson(key, artifact);
          registerHash(state, contentHash, this.storage.uri(key));
          await this.recordReuseRefs(state, this.storage.uri(key), chunks);

          if (!publishBeforeEmbedding) {
            await this.materializeChunks({ state, document, chunks, contentHash, pipelineVersion, vectorSpace: tunedProfile });
          }
          // The vectors exist: the index stage writes the full rows next, so a text write still waiting is moot.
          await textIndex?.stop();

          if (lateChunkingEnabled) {
            state.pendingPerformance.push({
              documentId: document.id,
              scope: "document",
              stageName: this.name,
              metric: "late-chunking-window",
              value: lateChunkingWindow,
              unit: "chunk",
              tags: ["document", "embedding", "late-chunking"],
              metadata: {
                chunkCount: chunks.length
              }
            });
          }

          const pricedEmbedding = buildPricedAiUsageLedgerEvent({
            provider: tunedProfile.provider,
            model: tunedProfile.model,
            metric: "embedding-tokens",
            inputTokens: totalTokens,
            ...(tunedProfile.runtime === "remote" ? {} : { costCents: 0 }),
          }, { fallback: { costPer1kInputTokens: this.config.costPer1kInputTokens, costPer1kOutputTokens: 0 } });
          const costCents = pricedEmbedding.costCents;

          if (tunedProfile.runtime !== "remote" && embeddedChunkCount > 0) state.usageLedger.record({
              provider: tunedProfile.provider,
              model: tunedProfile.model,
              metric: "embedding-tokens",
              amount: totalTokens,
              unit: "token",
              costCents,
              inputTokens: totalTokens,
              metadata: {
                documentId: document.id,
                artifact: this.storage.uri(key),
                runtime: tunedProfile.runtime,
                dimensions: embedded.vectors[0]?.length ?? tunedProfile.dimensions,
                batchSize: tunedProfile.batchSize,
                vectorBackends,
                chunks: chunks.length,
                canonicalBacked: Boolean(extracted.canonicalDocument),
                tokenSource,
                estimatedTokens,
                ...pricedEmbedding.metadata,
                ...embeddingCallRecord,
              }
            },
          );
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "embedding-dimensions",
            value: embedded.vectors[0]?.length ?? tunedProfile.dimensions,
            unit: "dimension",
            tags: ["document", "embedding", tunedProfile.runtime],
            metadata: {
              provider: tunedProfile.provider,
              model: tunedProfile.model,
              batchSize: tunedProfile.batchSize
            }
          });
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "embedding-chunk-count",
            value: chunks.length,
            unit: "chunk",
            tags: ["document", "embedding", "chunking"],
            metadata: {
              extractor: extracted.extractor,
              canonicalBacked: Boolean(extracted.canonicalDocument)
            }
          });
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            // The ingest report reads `detectedLanguage`. Metadata only: the
            // embedding model is fixed by the index config, never by the script.
            metric: "detected-language",
            value: detectedScript === "latin" || detectedScript === "und" ? 0 : 1,
            unit: "is-non-latin",
            tags: ["document", "language"],
            metadata: { detectedLanguage: detectLanguage(extracted.text), detectedScript, model: tunedProfile.model }
          });
          const reuseMetadata = {
            provider: tunedProfile.provider,
            model: tunedProfile.model,
            dimensions: tunedProfile.dimensions,
            seededFromPriorArtifact: Boolean(priorEmbeddingsUri),
            ...reuseLookup.stats
          };
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "embedding-reuse-hits",
            value: reuseHits,
            unit: "chunk",
            tags: ["document", "embedding", "reuse"],
            metadata: reuseMetadata
          });
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "embedding-reuse-misses",
            value: reuseMisses,
            unit: "chunk",
            tags: ["document", "embedding", "reuse"],
            metadata: { ...reuseMetadata, providerInputs: embeddedChunkCount }
          });
          return {
            artifactUri: this.storage.uri(key),
            stats: {
              chunks: chunks.length,
              dimensions: embedded.vectors[0]?.length ?? tunedProfile.dimensions,
              estimatedTokens: totalTokens,
              costCents,
              reuseHits,
              reuseMisses,
              providerInputs: embeddedChunkCount
            }
          };
        },
        signal
      );
    }));
  }

  /**
   * Keyword search without embeddings (`indexKeyword` with `embed` off): chunk each indexable document, store its
   * `document_chunks`, write its text-only rows (no vector) to the project's LanceDB chunks table in the embedding
   * space a later `hybrid` run fills in place, and stamp `documents.lexical_index_key`. Makes no embedding call and no
   * model call of any kind. The rows are the only keyword index, so a failed write fails the document (never a silent
   * success with nothing searchable), and a run without its tenant ids or the text writer refuses to start.
   */
  private async runKeywordOnly(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    const documents = indexableDocuments(state);
    if (documents.length === 0) return;
    const { orgId, projectId, id: runId } = state.run;
    if (!orgId?.trim() || !projectId?.trim()) {
      throw new Error("Keyword indexing requires the run's orgId and projectId for tenant isolation");
    }
    const indexText = this.indexDocumentText;
    const store = state.store?.content;
    if (!indexText || !store) {
      throw new Error("Keyword indexing needs the LanceDB text writer and the run's store; refusing to finish with nothing searchable");
    }
    // The route's model and dimensions name the table; nothing is loaded or called.
    const space = resolveEmbeddingModel(this.config, state.run.pipeline);
    if (!Number.isSafeInteger(space.dimensions) || space.dimensions < 1) {
      throw new Error(`Keyword indexing needs the embedding space's dimensions (${space.model} has none)`);
    }
    const chunkMaxTokens = chunkTokenBudget(space.modelUri);

    await runDocuments(documents, state.docConcurrency, async (document) => {
      const artifactSlot = `${document.id}:embeddings`;
      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "keyword index ready",
        async () => {
          const extracted = await extractTextForEmbedding(
            document,
            this.runner,
            this.storage,
            state.artifactLedger.readDocument(document.id, "markdown"),
            signal,
            state.artifactLedger.readDocument(document.id, "canonical-document")
          );
          if (extracted.schemaArtifact) {
            const schemaKey = `${runArtifactRoot(state.run, document.userId)}/json-schema/${document.id}.json`;
            await this.storage.putJson(schemaKey, extracted.schemaArtifact);
            state.artifactLedger.recordDocument(document.id, "json-schema", this.storage.uri(schemaKey));
          }
          // No dedup: the content hash never points a later run at a vectorless artifact.
          const { chunkDrafts, contentHash } = await this.draftChunks({ state, document, extracted, chunkMaxTokens, signal });
          const chunks = chunkDrafts.map((chunk, index) => {
            const rawText = chunk.text.trim();
            return buildChunkRecord({ state, document, extracted, chunk, index, rawText, text: rawText, contextPreamble: "", contextualizationSource: "heuristic" });
          });
          const pipelineVersion = createHash("sha256")
            .update(JSON.stringify(pipelineVersionFeatures(state.run.pipeline)))
            .digest("hex")
            .slice(0, 8);
          await this.materializeChunks({ state, document, chunks, contentHash, pipelineVersion, vectorSpace: space });

          // A document indexed by an earlier hybrid run keeps its vectors in this table, and a text upsert keeps a
          // matched row's vector. Remove them first: keyword search must not leave vectors of older (possibly
          // pre-redaction) text beside the new rows. Deleted rows leave history at the next maintenance prune.
          const location = projectVectorLocation(state.run, space);
          const staleVectors = await lanceDbDocumentVectorRowIds(location.uri, location.table, document.id);
          if (staleVectors.length > 0) {
            await this.deleteVectors(location.uri, location.table, staleVectors);
            console.log(`[embed] keyword-only document=${document.id} removed ${staleVectors.length} rows with vectors from an earlier run`);
          }

          if (chunks.length > 0) {
            const { written } = await indexText({
              orgId, projectId, runId, documentId: document.id, recordCount: chunks.length,
              space: { model: space.model, dimensions: space.dimensions },
              recordMetadata: { sourceKey: document.sourceKey, filename: document.filename },
              signal,
            });
            if (written) {
              await store.markDocumentLexicalIndexed({ orgId, runId, documentId: document.id }, lexicalIndexKey(runId, space.model, space.dimensions));
              recordDocumentMilestone(state.run, "lexical_indexed", document.pageCount);
            } else {
              console.warn(`[embed] keyword rows of document=${document.id} were replaced by a vector write; key not stamped`);
            }
          }

          // The chunks (no vectors) for stages that read them from the artifact, such as graph enrichment.
          const estimatedTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenEstimate, 0);
          const key = `${runArtifactRoot(state.run, document.userId)}/embeddings/${document.id}.json`;
          const artifact: ReusableEmbeddingArtifact = {
            documentId: document.id,
            embedding: space,
            vectorBackends: [],
            chunking: "semantic-heading-unicode-max-1800-chars-and-model-tokens",
            source: { mimeType: document.mimeType, filename: document.filename, extractor: extracted.extractor },
            chunks,
            usage: { estimatedTokens, tokenSource: "estimate", keywordOnly: true },
            runtime: { kind: "keyword-only" },
          };
          await this.storage.putJson(key, artifact);

          const allChunks = chunkDrafts.map((_chunk, index) => index);
          await completeDocumentPages(
            state, document, this.name,
            embeddingPageCompletions(chunkDrafts, [{ chunkIndexes: allChunks }])[0] ?? [],
            document.pageCount ?? 1,
          );
          state.pendingPerformance.push({
            documentId: document.id,
            scope: "document",
            stageName: this.name,
            metric: "keyword-chunk-count",
            value: chunks.length,
            unit: "chunk",
            tags: ["document", "keyword", "chunking"],
            metadata: { extractor: extracted.extractor, canonicalBacked: Boolean(extracted.canonicalDocument) },
          });
          return {
            artifactUri: this.storage.uri(key),
            stats: { chunks: chunks.length, keywordOnly: true, embeddingCalls: 0, estimatedTokens },
          };
        },
        signal
      );
    });
  }

  /**
   * The document's chunks, cut from its extracted text (HTML tables parsed in a parser VM first), with withheld-page
   * placeholders removed, and the hash of their content. Shared by the embedding path and keyword-only indexing.
   */
  private async draftChunks(args: {
    state: WorkflowState;
    document: WorkflowState["documents"][number];
    extracted: Awaited<ReturnType<typeof extractTextForEmbedding>>;
    chunkMaxTokens: number;
    signal?: AbortSignal;
  }): Promise<{ chunkDrafts: CanonicalChunk[]; contentHash: string }> {
    const { state, document, extracted, chunkMaxTokens, signal } = args;
    // HTML tables are parsed into cells in a parser VM before chunking (a fresh VM per
    // embed activity: ~4.8 s p50 in production, 2026-11-11). extract-markdown and
    // vision-extract store those cells from their already-warm VM lanes
    // (DOCSLURP_TABLE_CELLS_CACHE); only tables missing from that artifact go to a VM here.
    const tableSources = embedHtmlTableSources(extracted);
    let tableCells: TableCellsLookup | undefined;
    const cachedCellRetention = new TableCellRetention();
    let chunkDrafts: CanonicalChunk[] = [];
    let contentHash = "";
    try {
      // Never on a PII-policy run (tableCellsCacheActive): stored cells predate pii-detect's redaction or block.
      if (hasVmHtmlTableWork(tableSources) && tableCellsCacheActive(state.run.pipeline) && document.runId === state.run.id) {
        const lookupStarted = Date.now();
        const guest = tableCellsGuestVersion();
        if (guest.version === null) reportUnknownGuest(guest.reason);
        tableCells = await readTableCellsArtifact({
          storage: this.storage,
          key: tableCellsArtifactKey(state.run, document),
          runId: state.run.id,
          documentId: document.id,
          // Bound to exactly what embed read: an artifact written for other content (an older write landing late) is refused.
          generation: tableCellsGeneration(tableSources),
          guestVersion: guest.version,
          sources: tableSources,
          retention: cachedCellRetention,
          signal,
        });
        const reason = "reason" in tableCells ? tableCells.reason : null;
        // `stale` (written for other table sources, e.g. a late older write) is expected and logged at info.
        (tableCells.status === "invalid" || tableCells.status === "unavailable" ? console.warn : console.log)(
          `[table-cells] embed document=${document.id} status=${tableCells.status} hits=${tableCells.hits} ` +
            `misses=${tableCells.misses}${reason ? ` reason=${reason}` : ""} ms=${Date.now() - lookupStarted}`,
        );
        state.pendingPerformance.push({
          documentId: document.id,
          scope: "document",
          stageName: this.name,
          metric: "table-cells-reuse",
          value: tableCells.hits,
          unit: "table",
          tags: ["document", "tables"],
          metadata: { status: tableCells.status, hits: tableCells.hits, misses: tableCells.misses, ...(reason ? { reason } : {}), lookupMs: Date.now() - lookupStarted },
        });
      }
      const tableVmWork = hasVmHtmlTableWork(tableSources) && (tableCells === undefined || tableCells.misses > 0);
      chunkDrafts = await withPreparedHtmlTables(tableSources, this.runner, async () => extracted.canonicalDocument
        ? buildCanonicalChunksFromDocument(extracted.canonicalDocument, document.filename, {
            chunkOverlap: state.run.pipeline.chunkOverlap,
            maxTokens: chunkMaxTokens,
            sourceKind: document.mimeType.startsWith("image/") ? "image" : null
          })
        : await fallbackChunkDrafts(extracted.text, document.filename, state.run.pipeline.chunkOverlap, chunkMaxTokens, signal), signal, { cached: tableCells?.cached });
      // Withheld pages and sections are placeholders in the text: a chunk of placeholders only is not indexed, and a
      // chunk spanning a clean and a withheld page keeps its clean text and drops the withheld page.
      chunkDrafts = withoutPlaceholderChunks(chunkDrafts);
      contentHash = hashContent(
        JSON.stringify({
          documentTitle: document.filename,
          extractor: extracted.extractor,
          chunks: chunkDrafts.map((chunk) => ({
            text: chunk.text,
            headingPath: chunk.headingPath ?? [],
            pageNumber: chunk.pageNumber ?? null,
            pageNumbers: chunk.pageNumbers ?? []
          }))
        })
      );
    } finally {
      tableCells?.cached.clear();
      cachedCellRetention.release();
    }
    return { chunkDrafts, contentHash };
  }

  /** Point this org's reuse refs at the artifact just written; never fails the stage. */
  private async recordReuseRefs(
    state: WorkflowState,
    artifactUri: string,
    chunks: EmbeddingArtifact["chunks"],
  ): Promise<void> {
    const store = state.store?.content;
    if (!store || !state.run.orgId) return;
    const refs: EmbeddingReuseRef[] = [];
    for (const chunk of chunks) {
      const key = chunk.metadata?.embeddingInputKey;
      if (typeof key === "string" && chunk.vector.length > 0) refs.push({ key, artifactUri, chunkIndex: chunk.index });
    }
    try {
      await store.recordEmbeddingReuseRefs(state.run.orgId, refs);
    } catch (error) {
      console.warn(`[embed-reuse] ref write failed run=${state.run.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Reuse vectors while keeping artifact, chunk and citation ownership document-local. */
  private async materializeChunksFromArtifact(args: {
    state: WorkflowState;
    document: WorkflowState["documents"][number];
    artifactUri: string;
    contentHash: string;
    chunkDrafts: CanonicalChunk[];
    extracted: Awaited<ReturnType<typeof extractTextForEmbedding>>;
  }): Promise<string> {
    const key = keyFromStorageUri(args.artifactUri, this.storage.bucket);
    if (!key) {
      throw new Error(`unable to materialize deduplicated chunks from external artifact URI: ${args.artifactUri}`);
    }

    const original = await this.storage.getJson<EmbeddingArtifact>(key);
    const canonicalDocumentUri = args.state.artifactLedger.readDocument(args.document.id, "canonical-document") ?? null;
    const artifact: EmbeddingArtifact = {
      ...original,
      documentId: args.document.id,
      source: { ...original.source, filename: args.document.filename, mimeType: args.document.mimeType },
      chunks: original.chunks.map((chunk) => {
        const current = args.chunkDrafts[chunk.index];
        if (!current) throw new Error(`deduplicated chunk ${chunk.index} has no current source chunk`);
        // Vectors and contextualized text are reusable. Locations and evidence
        // belong to this extraction, even when the visible text is identical.
        const evidence = {
          headingPath: current.headingPath,
          pageNumber: current.pageNumber,
          pageNumbers: current.pageNumbers,
          blockIds: current.blockIds,
          blockTypes: current.blockTypes,
          evidenceType: current.evidenceType,
          canonicalDocumentUri,
          tableGranularity: current.tableGranularity ?? null,
          tableRowIndex: current.tableRowIndex ?? null,
          tableRowCount: current.tableRowCount ?? null,
          tableColumnNames: current.tableColumnNames ?? [],
          tableColumnTypes: current.tableColumnTypes ?? [],
          tableCells: current.tableCells ?? [],
          tableCell: current.tableCell ?? null,
          regionBoxes: current.regionBoxes ?? [],
          regions: current.regions ?? current.regionBoxes ?? [],
          regionCoordinateSpace: current.regionCoordinateSpace ?? null,
          sourceTrace: {
            ...current.sourceTrace,
            canonicalDocumentUri,
            parserArtifactUri: current.sourceTrace?.parserArtifactUri ?? args.extracted.canonicalDocument?.source.parserArtifactUri ?? null,
            sourceArtifactUri: current.sourceTrace?.sourceArtifactUri ?? args.extracted.canonicalDocument?.source.artifactUri ?? null,
            blockIds: current.blockIds,
            pageNumbers: current.pageNumbers,
            extractor: args.extracted.extractor,
          },
        };
        return {
          ...chunk,
          ...evidence,
          id: `${args.document.id}-${chunk.index.toString().padStart(3, "0")}`,
          metadata: { ...chunk.metadata, ...evidence, documentId: args.document.id,
            source: args.extracted.extractor, locator: current.locator ?? null, overlapIndex: current.overlapIndex ?? 0 },
        };
      }),
    };
    const ownKey = `${runArtifactRoot(args.state.run, args.document.userId)}/embeddings/${args.document.id}.json`;
    await this.storage.putJson(ownKey, artifact);
    const pipelineVersion = createHash("sha256")
      .update(JSON.stringify(pipelineVersionFeatures(args.state.run.pipeline)))
      .digest("hex")
      .slice(0, 8);

    await this.materializeChunks({
      state: args.state,
      document: args.document,
      chunks: artifact.chunks,
      contentHash: args.contentHash,
      pipelineVersion,
      vectorSpace: artifact.embedding,
    });
    return this.storage.uri(ownKey);
  }

  /**
   * Start writing the document's text rows to LanceDB while it is embedded, and stamp lexical_index_key once they
   * commit. Never fails the stage: without the key keyword search serves the document as it did before. `stop`
   * ends a write still waiting in the queue and resolves when the attempt has settled.
   */
  private startTextIndex(
    state: WorkflowState,
    document: WorkflowState["documents"][number],
    recordCount: number,
    space: { model: string; dimensions: number },
    signal?: AbortSignal,
  ): { stop(): Promise<void> } | null {
    const { orgId, projectId, id: runId } = state.run;
    const store = state.store?.content;
    const indexText = this.indexDocumentText;
    if (!indexText || !store || !orgId || !projectId || recordCount === 0) return null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const settled = (async () => {
      try {
        const { written } = await indexText({
          orgId, projectId, runId, documentId: document.id, recordCount,
          space: { model: space.model, dimensions: space.dimensions },
          recordMetadata: { sourceKey: document.sourceKey, filename: document.filename },
          signal: controller.signal,
        });
        if (!written || controller.signal.aborted) return;
        await store.markDocumentLexicalIndexed({ orgId, runId, documentId: document.id }, lexicalIndexKey(runId, space.model, space.dimensions));
        recordDocumentMilestone(state.run, "lexical_indexed", document.pageCount);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn(`[embed] text rows not written to LanceDB document=${document.id}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        }
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    })();
    const key = `${runId}:${document.id}`;
    const handle = {
      stop: async () => {
        controller.abort();
        if (this.textIndexes.get(key) === handle) this.textIndexes.delete(key);
        // A write that is draining the queue for other documents finishes on its own; do not hold embed for it.
        await Promise.race([settled, delay(TEXT_INDEX_STOP_WAIT_MS)]);
      },
    };
    this.textIndexes.set(key, handle);
    return handle;
  }

  private async materializeChunks(args: {
    state: WorkflowState;
    document: WorkflowState["documents"][number];
    chunks: EmbeddingArtifact["chunks"];
    contentHash: string;
    pipelineVersion: string;
    /** The embedding space the document's LanceDB rows live in. */
    vectorSpace?: { model: string; dimensions: number };
  }): Promise<void> {
    // Unbound states (unit tests, a page task) persist no chunks; every stage activity's state is bound (loadRunState).
    if (!args.state.store) {
      return;
    }

    const dbChunks = args.chunks.map((c) => ({
      id: c.id,
      documentId: args.document.id,
      runId: args.state.run.id,
      userId: args.document.userId,
      chunkIndex: c.index,
      text: c.text,
      headingPath: c.headingPath ?? [],
      pageNumber: c.pageNumber ?? undefined,
      tokenEstimate: c.tokenEstimate,
      metadata: c.metadata ?? {},
      contentHash: args.contentHash,
      pipelineVersion: args.pipelineVersion
    }));
    const store = args.state.store.content;
    const scope = { orgId: args.state.run.orgId ?? null, runId: args.state.run.id, documentId: args.document.id };
    // Ids are `<document>-<index>`, so a retry with fewer or zero chunks leaves the old
    // tail behind; drop it before the marker makes the set servable.
    const keep = dbChunks.map((chunk) => chunk.id);
    // An earlier attempt may have indexed those chunks: native search serves
    // LanceDB rows without re-reading Postgres, so drop them there first.
    // A failed delete fails the stage while Postgres still lists the ids, so
    // the retry deletes them again. The stale read does not depend on the insert
    // (kept ids are excluded from it), so both go out in one round trip.
    const [, stale] = await Promise.all([
      store.insertChunks(scope, dbChunks),
      args.vectorSpace && args.state.run.orgId
        ? store.staleDocumentChunkIds(scope, keep)
        : undefined,
    ]).then(([inserted, ids]) => [inserted, ids ?? []] as const);
    if (stale.length > 0 && args.vectorSpace && args.state.run.orgId) {
      const location = projectVectorLocation(args.state.run, args.vectorSpace);
      await this.deleteVectors(location.uri, location.table, stale);
      args.state.staleVectorIds.set(args.document.id, stale);
    }
    // Keyword search can serve the chunks from here on, ahead of the index stage.
    await store.finalizeDocumentChunks(scope, keep, dbChunks.length > 0);
    if (dbChunks.length > 0) recordDocumentMilestone(args.state.run, "lexical_searchable", args.document.pageCount);
  }
}

/** One chunk's stored record (Postgres `document_chunks`, the embedding artifact, LanceDB hydration). */
function buildChunkRecord(args: {
  state: WorkflowState;
  document: WorkflowState["documents"][number];
  extracted: Awaited<ReturnType<typeof extractTextForEmbedding>>;
  chunk: CanonicalChunk;
  index: number;
  rawText: string;
  text: string;
  contextPreamble: string;
  contextualizationSource: string;
  /** The embedding input key and whether its vector was reused; absent for keyword-only chunks (no embedding). */
  embeddingReuse?: { key: string | undefined; reused: boolean };
}) {
  const { state, document, extracted, chunk, index, rawText, text, contextPreamble, contextualizationSource, embeddingReuse } = args;
  const tokenEstimate = estimateTokens(text);
  return {
    id: `${document.id}-${index.toString().padStart(3, "0")}`,
    index,
    text,
    tokenEstimate,
    vector: [] as number[],
    headingPath: chunk.headingPath,
    pageNumber: chunk.pageNumber,
    pageNumbers: chunk.pageNumbers,
    blockIds: chunk.blockIds,
    blockTypes: chunk.blockTypes,
    evidenceType: chunk.evidenceType,
    canonicalDocumentUri: state.artifactLedger.readDocument(document.id, "canonical-document") ?? null,
    tableGranularity: chunk.tableGranularity ?? null,
    tableRowIndex: chunk.tableRowIndex ?? null,
    tableRowCount: chunk.tableRowCount ?? null,
    tableColumnNames: chunk.tableColumnNames ?? [],
    tableColumnTypes: chunk.tableColumnTypes ?? [],
    tableCells: chunk.tableCells ?? [],
    tableCell: chunk.tableCell ?? null,
    regionBoxes: chunk.regionBoxes ?? [],
    regions: chunk.regions ?? chunk.regionBoxes ?? [],
    regionCoordinateSpace: chunk.regionCoordinateSpace ?? null,
    sourceTrace: chunk.sourceTrace ?? null,
    metadata: {
      documentId: document.id,
      source: extracted.extractor,
      headingPath: chunk.headingPath,
      pageNumber: chunk.pageNumber,
      pageNumbers: chunk.pageNumbers,
      blockIds: chunk.blockIds,
      blockTypes: chunk.blockTypes,
      evidenceType: chunk.evidenceType,
      tableGranularity: chunk.tableGranularity ?? null,
      tableRowIndex: chunk.tableRowIndex ?? null,
      tableRowCount: chunk.tableRowCount ?? null,
      tableColumnNames: chunk.tableColumnNames ?? [],
      tableColumnTypes: chunk.tableColumnTypes ?? [],
      tableCells: chunk.tableCells ?? [],
      tableCell: chunk.tableCell ?? null,
      regionBoxes: chunk.regionBoxes ?? [],
      regions: chunk.regions ?? chunk.regionBoxes ?? [],
      regionCoordinateSpace: chunk.regionCoordinateSpace ?? null,
      locator: chunk.locator ?? null,
      sourceTrace: chunk.sourceTrace ?? {
        canonicalDocumentUri: state.artifactLedger.readDocument(document.id, "canonical-document") ?? null,
        parserArtifactUri: extracted.canonicalDocument?.source.parserArtifactUri ?? null,
        sourceArtifactUri: extracted.canonicalDocument?.source.artifactUri ?? null,
        blockIds: chunk.blockIds,
        pageNumbers: chunk.pageNumbers,
        extractor: extracted.extractor
      },
      overlapIndex: chunk.overlapIndex ?? 0,
      canonicalDocumentUri: state.artifactLedger.readDocument(document.id, "canonical-document") ?? null,
      rawText,
      contextPreamble,
      contextualized: text !== rawText,
      contextualizationSource,
      ...(embeddingReuse ? { embeddingInputKey: embeddingReuse.key, embeddingReused: embeddingReuse.reused } : {})
    }
  };
}

/**
 * DOCSLURP_EARLY_LEXICAL_INDEX=on (exact value, default off): with early lexical chunks on, also write each
 * document's chunk rows to LanceDB before embedding, so keyword search reads them there instead of from Postgres.
 * Needs migration 20261127T2148 (documents.lexical_index_key).
 */
/** How long a document's embed waits for its text write to wind down after telling it to stop. */
const TEXT_INDEX_STOP_WAIT_MS = 1_000;

export function earlyLexicalIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DOCSLURP_EARLY_LEXICAL_INDEX === "on";
}

/**
 * Each chunk embedded with its neighbours as context ("late chunking"). Neighbours join nearest first and each side
 * stops at the first neighbour that does not fit: skipping one and taking a farther chunk would leave a gap that
 * the joined prefix or suffix still contains, and cut the focus chunk off the end of the model window.
 */
export function buildLateChunkedEmbeddingInputs(chunks: string[], enabled: boolean, windowSize: number, maxInputTokens: number): string[] {
  if (!enabled || chunks.length <= 1) {
    return chunks;
  }

  const radius = Math.max(1, Math.min(windowSize, 6));
  const costs = chunks.map((chunk) => estimateTokens(chunk) + 2);
  const assemble = (index: number, before: number, after: number): string => {
    const prefix = chunks.slice(before, index).join("\n\n");
    const suffix = chunks.slice(index + 1, after + 1).join("\n\n");
    return [prefix ? `Context before:\n${prefix}` : "", `Focus chunk:\n${chunks[index]}`, suffix ? `Context after:\n${suffix}` : ""]
      .filter(Boolean)
      .join("\n\n");
  };
  return chunks.map((_chunk, index) => {
    let room = maxInputTokens - costs[index]! - 16; // labels
    let before = index;
    let after = index;
    let beforeOpen = true;
    let afterOpen = true;
    for (let distance = 1; distance <= radius && (beforeOpen || afterOpen); distance++) {
      const previous = index - distance;
      if (beforeOpen) {
        if (previous >= 0 && costs[previous]! <= room) { room -= costs[previous]!; before = previous; }
        else beforeOpen = false;
      }
      const following = index + distance;
      if (afterOpen) {
        if (following < chunks.length && costs[following]! <= room) { room -= costs[following]!; after = following; }
        else afterOpen = false;
      }
    }
    // The estimate is the contract: drop context, farthest first, until the whole input fits; the bare chunk is
    // always within the chunking budget.
    let input = assemble(index, before, after);
    while ((before < index || after > index) && estimateTokens(input) > maxInputTokens) {
      if (index - before >= after - index) before += 1;
      else after -= 1;
      input = assemble(index, before, after);
    }
    return input;
  });
}

const DEFAULT_EMBED_BATCH_CONCURRENCY = 4;
const DEFAULT_EMBED_PROGRESS_INTERVAL_MS = 500;

/** Hosted embedding requests in flight per document (EMBED_BATCH_CONCURRENCY, 1 = serial). */
export function embedBatchConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.EMBED_BATCH_CONCURRENCY ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, 32) : DEFAULT_EMBED_BATCH_CONCURRENCY;
}

/** Minimum gap between embed progress checkpoints (EMBED_PROGRESS_INTERVAL_MS, 0 = every batch). */
export function embedProgressIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.EMBED_PROGRESS_INTERVAL_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_EMBED_PROGRESS_INTERVAL_MS;
}

function maxEmbedWindowPages(): number {
  return Math.max(
    1,
    Number(process.env.DOCSLURP_EMBED_MAX_WINDOW_PAGES ?? DEFAULT_MAX_EMBED_WINDOW_PAGES),
  );
}

function maxEmbedWindowChunks(runtime?: string): number {
  return Math.max(
    1,
    Number(process.env.DOCSLURP_EMBED_MAX_WINDOW_CHUNKS ?? (runtime === "remote" ? 512 : DEFAULT_MAX_EMBED_WINDOW_CHUNKS)),
  );
}

/** Count a physical page only after its last chunk's window succeeds. */
export function embeddingPageCompletions(
  chunks: Array<{ pageNumber?: number | null; pageNumbers?: number[] }>,
  windows: Array<{ chunkIndexes: number[] }>,
): number[][] {
  const lastWindow = new Map<number, number>();
  windows.forEach((window, windowIndex) => {
    for (const index of window.chunkIndexes) {
      const chunk = chunks[index];
      for (const page of [...(chunk?.pageNumbers ?? []), chunk?.pageNumber]) {
        if (typeof page === "number" && Number.isInteger(page) && page > 0) lastWindow.set(page, windowIndex);
      }
    }
  });
  const result: number[][] = windows.map(() => []);
  for (const [page, windowIndex] of lastWindow) result[windowIndex]!.push(page);
  return result.map(pages => pages.sort((a, b) => a - b));
}

function buildEmbeddingWindows(
  chunks: CanonicalChunk[],
  options: { maxPages: number; maxChunks: number },
): Array<{
  chunkIndexes: number[];
  startPage?: number;
  endPage?: number;
}> {
  const windows: Array<{
    chunkIndexes: number[];
    startPage?: number;
    endPage?: number;
  }> = [];
  let current: {
    chunkIndexes: number[];
    startPage?: number;
    endPage?: number;
  } = { chunkIndexes: [] };

  for (let index = 0; index < chunks.length; index++) {
    const pageNumbers = normalizedChunkPages(chunks[index]);
    const chunkStart = pageNumbers[0];
    const chunkEnd = pageNumbers[pageNumbers.length - 1];
    const nextStart = current.startPage ?? chunkStart;
    const nextEnd = Math.max(
      current.endPage ?? chunkEnd ?? 0,
      chunkEnd ?? current.endPage ?? 0,
    ) || undefined;
    const pageSpan =
      nextStart && nextEnd ? Math.max(1, nextEnd - nextStart + 1) : undefined;
    const shouldStartNewWindow =
      current.chunkIndexes.length > 0 &&
      (current.chunkIndexes.length >= options.maxChunks ||
        (pageSpan !== undefined && pageSpan > options.maxPages));

    if (shouldStartNewWindow) {
      windows.push(current);
      current = { chunkIndexes: [] };
    }

    current.chunkIndexes.push(index);
    if (chunkStart) {
      current.startPage = current.startPage
        ? Math.min(current.startPage, chunkStart)
        : chunkStart;
    }
    if (chunkEnd) {
      current.endPage = current.endPage
        ? Math.max(current.endPage, chunkEnd)
        : chunkEnd;
    }
  }

  if (current.chunkIndexes.length > 0) {
    windows.push(current);
  }

  return windows;
}

function normalizedChunkPages(chunk: CanonicalChunk | undefined): number[] {
  const pages = [
    ...(Array.isArray(chunk?.pageNumbers) ? chunk.pageNumbers : []),
    typeof chunk?.pageNumber === "number" ? chunk.pageNumber : undefined,
  ].filter((page): page is number => typeof page === "number" && page > 0);

  return [...new Set(pages)].sort((a, b) => a - b);
}

async function fallbackChunkDrafts(
  text: string,
  fallback: string,
  chunkOverlap: boolean,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<CanonicalChunk[]> {
  const { texts, headingPaths } = await buildChunksCooperative(text, fallback, { chunkOverlap, maxTokens }, signal);
  return texts.map((chunkText, index) => ({
    text: chunkText,
    headingPath: headingPaths[index] ?? [],
    pageNumber: null,
    pageNumbers: [],
    blockIds: [],
    blockTypes: ["raw"],
    evidenceType: "raw",
    chunkIndex: index
  }));
}

/**
 * Chunks with PII placeholders removed (see `withoutPiiPlaceholders`); chunks left empty are dropped. A chunk that loses
 * a withheld page loses it from its pages and its source trace too, and one left with a single page is on that page.
 */
export function withoutPlaceholderChunks<T extends { text: string; pageNumber: number | null; pageNumbers: number[]; sourceTrace?: { pageNumbers?: number[] } | null }>(chunks: T[]): T[] {
  return chunks.flatMap((chunk) => {
    const cleaned = withoutPiiPlaceholders(chunk.text);
    if (!cleaned.changed) return [chunk];
    if (!cleaned.text) return [];
    const withheld = new Set(cleaned.withheldPages);
    if (withheld.size === 0) return [{ ...chunk, text: cleaned.text }];
    // A section placeholder has no page: such a chunk keeps its pages (the section is gone from its text).
    const pageNumbers = chunk.pageNumbers.filter((page) => !withheld.has(page));
    const pageNumber = pageNumbers.length === 1 ? pageNumbers[0]! : chunk.pageNumber !== null && withheld.has(chunk.pageNumber) ? null : chunk.pageNumber;
    const sourceTrace = chunk.sourceTrace && Array.isArray(chunk.sourceTrace.pageNumbers)
      ? { ...chunk.sourceTrace, pageNumbers: chunk.sourceTrace.pageNumbers.filter((page) => !withheld.has(page)) }
      : chunk.sourceTrace;
    return [{ ...chunk, text: cleaned.text, pageNumbers, pageNumber, ...(sourceTrace !== undefined ? { sourceTrace } : {}) }];
  });
}
