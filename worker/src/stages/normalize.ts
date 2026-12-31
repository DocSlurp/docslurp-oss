import type { Stage } from "../pipeline/pipeline.js";
import { runDocumentStage, runDocuments, } from "../pipeline/checkpoints.js";
import { healthyDocuments } from "../pipeline/document-health.js";
import path from "node:path";
import type { CommandPlan, CommandRunner } from "../tools/runner.js";

/**
 * The stage's recorded artifact: the tool and whether it is present, never a path. Stage states and run artifacts accept
 * only storage keys the run's organization owns, so a note that carries the source key (or a binary path) is refused by
 * the database and fails the document.
 */
export function normalizeToolNote(plan: Pick<CommandPlan, "binary" | "available">): string {
  return `${path.basename(plan.binary.replaceAll("\\", "/"))} (${plan.available ? "available" : "missing"})`;
}

export class NormalizeStage implements Stage {
  readonly name = "normalize";

  constructor(private readonly runner: CommandRunner) {}

  async run(state: import("../pipeline/pipeline.js").WorkflowState, signal?: AbortSignal): Promise<void> {
    await runDocuments(healthyDocuments(state), state.docConcurrency, async (document) => {
      const artifactSlot = `${document.id}:normalize`;
      const normalizedFormat = state.artifactLedger.readDocument(document.id, "normalizedFormat");

      if (normalizedFormat !== undefined && normalizedFormat !== "pdf") {
        await runDocumentStage(
          state,
          document,
          this.name,
          artifactSlot,
          "skipped (non-pdf)",
          async () => {
            return {
              artifactUri: "",
              stats: {
                skipped: true,
                normalizedFormat,
              },
            };
          },
          signal
        );
        return;
      }

      await runDocumentStage(
        state,
        document,
        this.name,
        artifactSlot,
        "normalized source document",
        async () => {
          return {
            artifactUri: normalizeToolNote(await this.runner.pdfInfo(document.sourceKey)),
            stats: {
              sourceKey: document.sourceKey
            }
          };
        },
        signal
      );
    });
  }
}
