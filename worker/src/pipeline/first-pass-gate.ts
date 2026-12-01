/*
 * The first pass's publish gate: nothing it extracts becomes searchable before the document's malware verdict is clean.
 *
 * The first pass runs after the quarantine stage today, so the default gate only checks that verdict is recorded: the
 * document's quarantine checkpoint completed (a clean scan) and no stage failed it. Quarantine work that changes when the
 * verdict arrives (a scan that runs beside extraction) replaces the gate with `setFirstPassPublishGate`, never weakens it:
 *  - `awaitClean` resolves true only for a clean verdict, false for anything else (infected, failed, unknown);
 *  - the first pass calls it for every document before the step that marks it keyword searchable (embed), and a document
 *    whose gate does not pass is left to the stage loop, which applies the same rules.
 * With quarantine disabled by configuration (config.quarantineEnabled false) there is no verdict to wait for, exactly as
 * for every other stage.
 */
import type { WorkflowState } from "./pipeline.js";

export interface FirstPassPublishGate {
  /** True only when the document's malware verdict is recorded clean. Never throws for a verdict; throws for infrastructure. */
  awaitClean(args: { state: WorkflowState; documentId: string; quarantineEnabled: boolean; signal?: AbortSignal }): Promise<boolean>;
}

/** How often, and for how long at most, the gate re-reads a concurrent scan's pending verdict. */
export const SCAN_VERDICT_POLL_MS = 500;
export const SCAN_VERDICT_WAIT_MS = 15 * 60_000;

export const recordedVerdictGate: FirstPassPublishGate = {
  async awaitClean({ state, documentId, quarantineEnabled, signal }) {
    const stages = state.documentStages.get(documentId);
    if (stages && [...stages.values()].some((stage) => stage.status === "failed")) return false;
    if (!quarantineEnabled) return true;
    if (stages?.get("quarantine")?.status !== "completed") return false;
    // Concurrent quarantine (scan-verdict.ts): inspection completed `quarantine`, but the malware scan may still be running
    // beside this batch. Wait for its verdict; only `clean` (or no deferred scan at all, null) publishes. Without a store
    // there is no verdict to read: only a run that never deferred its scan (state.quarantineConcurrent unset) passes.
    if (!state.store) return !state.quarantineConcurrent;
    const deadline = Date.now() + SCAN_VERDICT_WAIT_MS;
    for (;;) {
      const verdict = (await state.store.records.documentScanVerdicts(state.run.id, [documentId])).get(documentId);
      if (verdict === null || verdict === "clean") return true;
      if (verdict !== "pending" || Date.now() >= deadline || signal?.aborted) return false;
      await new Promise((resolve) => setTimeout(resolve, SCAN_VERDICT_POLL_MS));
    }
  },
};

let gate: FirstPassPublishGate = recordedVerdictGate;

export function firstPassPublishGate(): FirstPassPublishGate {
  return gate;
}

/** Replace the gate (a concurrent quarantine verdict). Tests reset it with `recordedVerdictGate`. */
export function setFirstPassPublishGate(next: FirstPassPublishGate): void {
  gate = next;
}
