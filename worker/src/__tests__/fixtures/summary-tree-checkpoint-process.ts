import { readFile } from "node:fs/promises";
import path from "node:path";

import { artifactUri, DISTINCT_TEST_PRICING, installTestPricing, normalizePipelineFeatures } from "@docslurp/shared";
import postgres from "postgres";

import type { Config } from "../../config.js";
import { runUsageEventStatements } from "../../db/usage-event-store.js";
import { PipelineUsageEventLedger } from "../../pipeline/usage-ledger.js";
import { runSummaryTreeForDocument, type SummaryTreeStorage } from "../../stages/summary-tree.js";

// This process is killed by the parent after acknowledging a committed checkpoint.
const [databaseUrl, executionGeneration, artifactFile, price] = process.argv.slice(2) as [string, string, string, string];
const sql = postgres(databaseUrl, { max: 1, prepare: false });
installTestPricing({ ...DISTINCT_TEST_PRICING, summaryTreeCallCredits: () => Number(price) });
const run = { id: "run-1", orgId: "o1", projectId: "w", userId: "u1", stats: {} };
const usageLedger = new PipelineUsageEventLedger();
const key = "u1/run-1/embeddings/long.json";
const objects = new Map([[key, await readFile(artifactFile)]]);
const storage: SummaryTreeStorage = {
  bucket: "test-bucket",
  uri: (name) => artifactUri("test-bucket", name),
  async getBytes(name) {
    const bytes = objects.get(name);
    if (!bytes) throw Object.assign(new Error("Missing fixture object"), { name: "NoSuchKey" });
    return bytes;
  },
  async putBytes(name, bytes) { objects.set(name, Buffer.from(bytes)); },
  async listKeys(options) {
    return { keys: [...objects.keys()].filter((name) => name.startsWith(options?.prefix ?? "")), truncated: false };
  },
  async deleteKeys(names) { for (const name of names) objects.delete(name); },
  async openStream(name) {
    const bytes = await this.getBytes(name);
    return { stream: (async function* () { yield bytes; })() };
  },
};
let nodeId: string | undefined;
await runSummaryTreeForDocument({
  sql, storage, executionGeneration, runId: run.id, runRoot: "u1/run-1",
  config: { costPer1kInputTokens: 0.001, costPer1kOutputTokens: 0.002 } as Config,
  pipeline: normalizePipelineFeatures({ summaryTree: { enabled: true } }),
  scope: { orgId: run.orgId, projectId: run.projectId },
  document: { id: "long", normalizedFormat: "markdown", mimeType: "text/markdown", chunkCount: 300 },
  embeddingArtifactUri: storage.uri(key),
  spendRefusal: async () => null,
  usage: {
    record(input, charge) {
      usageLedger.record(input);
      if (charge) usageLedger.enqueue(charge);
    },
    async flush() {
      const batch = usageLedger.checkpoint();
      if (!batch.events.length) return;
      const { statements } = runUsageEventStatements({ client: sql, state: { run, usageLedger }, usageEvents: batch.events });
      const inserted = (await Promise.all(statements)).flat().length;
      batch.commit();
      process.send?.({ nodeId, inserted });
      // Leave the result unsaved until the parent terminates the process.
      await new Promise<never>(() => {});
    },
  },
  overrides: {
    env: { DOCSLURP_SUMMARY_TREE_BUILD: "on" },
    concurrency: 1,
    tmpDirectory: path.dirname(artifactFile),
    summarize: async (request) => {
      nodeId = request.nodeId;
      return { text: "Example heading\nA synthetic summary.", finishReason: "stop", usage: { inputTokens: 210, outputTokens: 55 } };
    },
  },
});
throw new Error("The test worker completed before committing a usage batch");
