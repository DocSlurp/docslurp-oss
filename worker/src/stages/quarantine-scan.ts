/*
 * Concurrent quarantine (PipelineWorkflowInput.quarantineConcurrent; temporal/quarantine-concurrent.ts).
 *
 * `quarantine` inspected the upload (sniff, verified file facts, archive checks), recorded the parse decision and left the
 * document's verdict `pending` (documents.scan_verdict, @docslurp/shared scan-verdict.ts): extraction runs, but nothing
 * it writes is served while the verdict is not clean.
 *
 * - QuarantineScanStage (`quarantine:scan`) runs beside extraction: the malware scan of the same bytes, by the same rules
 *   as the sequential quarantine. Clean moves the verdict to `clean`; anything else (infected, unscannable, a limit hit, a
 *   scan error under the fail-closed policy, bytes that changed since inspection) records `refused`, clears the parse
 *   decision and fails the document with the same public reasons as today.
 * - QuarantineReleaseStage (`quarantine:release`) runs after the workflow awaited the scan, before the first publishing
 *   stage, when extraction has stopped writing: every document whose verdict is not `clean` (a scan that errored, never ran
 *   or never answered stays `pending`) is refused, and its extraction outputs are purged.
 */
import { stat } from "node:fs/promises";

import { quarantineFailureText, QUARANTINE_RELEASE_STAGE, QUARANTINE_SCAN_STAGE, type ScanVerdict } from "@docslurp/shared";

import type { Config } from "../config.js";
import { malwareDefinitionReasons, malwareScanReasons, type QuarantineArtifact, type QuarantineReason } from "../lib/quarantine.js";
import { clearParseSource, originalSourceForQuarantine } from "../lib/parse-source.js";
import { runArtifactRoot } from "../lib/artifact-root.js";
import { trustedTempDownloadPattern } from "../lib/temp-file-names.js";
import { DocumentStageError, runDocumentStage, runDocuments } from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import type { Stage, WorkflowState } from "../pipeline/pipeline.js";
import { sha256File, verifyQuarantineUpload } from "../sandbox/source-integrity.js";
import { clamScanBudgetMs } from "../tools/clam-limits.js";
import { quarantineScanSnapshotEnabled, type CommandRunner } from "../tools/runner.js";
import { type ArtifactStore, buildArtifactStorageKey, cleanupTempFile, keyFromStorageUri, sourceStorageKey } from "../tools/storage.js";

/** The stage error of a document refused by its concurrent scan: the same public reason text as the sequential quarantine. */
function refusal(reasons: QuarantineReason[], artifactUri?: string): DocumentStageError {
  const errors = reasons.filter((reason) => reason.severity === "error");
  return new DocumentStageError(quarantineFailureText(errors.map((reason) => reason.code), errors.map((reason) => reason.message)), {
    ...(artifactUri ? { artifactUri } : {}),
    stats: { decision: "quarantined", reasonCodes: reasons.map((reason) => reason.code), concurrent: true },
  });
}

const NOT_SCANNED: QuarantineReason = { code: "malware-scan-error", severity: "error", message: "malware scan failed" };

async function verdicts(state: WorkflowState, documentIds: string[]): Promise<Map<string, ScanVerdict | null>> {
  if (!state.store) throw new Error("concurrent quarantine needs a store to read scan verdicts");
  return await state.store.records.documentScanVerdicts(state.run.id, documentIds);
}

export class QuarantineScanStage implements Stage {
  readonly name = QUARANTINE_SCAN_STAGE;

  constructor(
    private readonly runner: CommandRunner,
    private readonly storage: ArtifactStore,
    private readonly config: Config,
  ) {}

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    if (!this.config.quarantineEnabled) return;
    const documents = healthyDocuments(state);
    const recorded = await verdicts(state, documents.map((document) => document.id));
    const pending = documents.filter((document) => recorded.get(document.id) === "pending");
    const snapshot = quarantineScanSnapshotEnabled();
    const perDocument = <T>(fn: () => Promise<T>): Promise<T> => snapshot ? this.runner.withMalwareScanner(fn) : fn();
    await runDocuments(pending, state.docConcurrency, async (document) => {
      await runDocumentStage(state, document, this.name, `${document.id}:${this.name}`, "document malware scan completed", async () => {
        const store = state.store!;
        const key = buildArtifactStorageKey(...runArtifactRoot(state.run, document.userId).split("/"), "quarantine", `${document.id}.scan.json`);
        const reasons: QuarantineReason[] = [];
        const inspected = state.artifactLedger.readDocument(document.id, "quarantine");
        const inspectedKey = inspected ? keyFromStorageUri(inspected, this.storage.bucket) : null;
        const deferred = inspectedKey
          ? (await this.storage.getJson<QuarantineArtifact>(inspectedKey).catch(() => null))?.malwareScanDeferred ?? null
          : null;
        const scan = await perDocument(async () => {
          const original = originalSourceForQuarantine(document);
          const tempFile = await this.storage.downloadSourceToTempFile(
            sourceStorageKey(original.sourceKey),
            trustedTempDownloadPattern("docslurp-quarantine-scan-", document),
            { maxBytes: Math.max(this.config.quarantineMaxSingleEntryBytes, this.config.quarantineMaxTotalUncompressedBytes, deferred?.bytes ?? 0) },
          );
          try {
            const sha = await sha256File(tempFile);
            verifyQuarantineUpload(original, sha);
            // The bytes scanned must be the bytes inspection accepted and parsers read (the recorded parse decision).
            if (!document.sourceSha256 || sha !== document.sourceSha256) {
              reasons.push({ ...NOT_SCANNED, details: { reason: "source-changed-since-inspection" } });
              return null;
            }
            const bytes = (await stat(tempFile)).size;
            return await this.runner.scanForMalware(tempFile, signal, clamScanBudgetMs({ bytes, pages: deferred?.scanPageObjects ?? null }));
          } finally {
            await cleanupTempFile(tempFile);
          }
        });
        if (scan) reasons.push(...malwareScanReasons(scan, this.config), ...malwareDefinitionReasons(scan));
        const clean = !reasons.some((reason) => reason.severity === "error");
        await this.storage.putArtifactJson(key, { documentId: document.id, concurrent: true, decision: clean ? "accepted" : "quarantined", malwareScan: scan, reasons });
        const artifactUri = this.storage.uri(key);
        if (clean) {
          if (!(await store.records.setDocumentScanVerdict(state.run.id, document.id, "clean", ["pending"]))) {
            throw new Error(`scan verdict of document ${document.id} did not move from pending to clean`);
          }
          return { artifactUri, stats: { decision: "accepted", malwareStatus: scan?.status ?? null, malwareDatabaseStatus: scan?.databaseStatus ?? null } };
        }
        console.warn(`[quarantine] document=${document.id} decision=quarantined concurrent=true reasons=${reasons.map((reason) => reason.code).join(",")} engine=${scan?.engine ?? null} signature=${JSON.stringify(scan?.signature ?? null)}`);
        await store.records.setDocumentScanVerdict(state.run.id, document.id, "refused");
        await store.records.setDocumentParseSource(state.run.id, document.id, null);
        clearParseSource(document);
        throw refusal(reasons, artifactUri);
      }, signal);
    });
  }
}

export class QuarantineReleaseStage implements Stage {
  readonly name = QUARANTINE_RELEASE_STAGE;

  constructor(
    private readonly storage: ArtifactStore,
    private readonly config: Config,
  ) {}

  async run(state: WorkflowState, signal?: AbortSignal): Promise<void> {
    if (!this.config.quarantineEnabled) return;
    const recorded = await verdicts(state, state.documents.map((document) => document.id));
    const healthy = new Set(healthyDocuments(state).map((document) => document.id));
    const blocked = state.documents.filter((document) => {
      const verdict = recorded.get(document.id);
      return verdict === "pending" || verdict === "refused";
    });
    await runDocuments(blocked, state.docConcurrency, async (document) => {
      const store = state.store!;
      // A scan that errored, was never run or never answered: refused (fail closed).
      if (recorded.get(document.id) === "pending") await store.records.setDocumentScanVerdict(state.run.id, document.id, "refused", ["pending"]);
      await store.records.setDocumentParseSource(state.run.id, document.id, null);
      await this.purge(state, document.id);
      if (!healthy.has(document.id)) return;
      await runDocumentStage(state, document, this.name, `${document.id}:${this.name}`, "document released", async () => {
        throw refusal([NOT_SCANNED]);
      }, signal);
    });
  }

  /** Delete what extraction wrote for the document: its database rows and figure objects, and its stored artifacts. */
  private async purge(state: WorkflowState, documentId: string): Promise<void> {
    const { assetKeys } = await state.store!.records.purgeRefusedDocumentOutputs({ orgId: state.run.orgId ?? null, runId: state.run.id, documentId });
    const keep = new Set([`${documentId}:quarantine`, `${documentId}:${QUARANTINE_SCAN_STAGE}`]);
    const artifactKeys = Object.entries(state.artifactLedger.all())
      // Artifact slots hold storage URIs; other ledger values (counts, flags) are not objects.
      .filter(([slot, uri]) => slot.startsWith(`${documentId}:`) && !keep.has(slot) && uri.includes("://"))
      .map(([, uri]) => keyFromStorageUri(uri, this.storage.bucket))
      .filter((key): key is string => !!key);
    const keys = [...new Set([...assetKeys, ...artifactKeys])];
    if (keys.length > 0) await this.storage.deleteKeys(keys);
    console.warn(`[quarantine] document=${documentId} status=refused-outputs-purged concurrent=true objects=${keys.length}`);
  }
}
