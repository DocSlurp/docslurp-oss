import {
  buildPricedAiUsageLedgerEvent,
  formatAiUsageConsoleLog,
  hasAiUsageLedgerTokens,
  priceAiUsageEvent,
  type AiUsageLedgerEvent,
  type AiUsagePricing,
} from "@docslurp/shared";
import type { JsonMap } from "../models.js";

export type WorkerAiUsageEvent = AiUsageLedgerEvent & { id?: string };

export interface WorkerAiUsageInput {
  id?: string;
  provider: string;
  model: string;
  metric: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Of inputTokens, those served from / written to the provider's prompt cache (else read from metadata). */
  cachedInputTokens?: number | null;
  cacheWriteInputTokens?: number | null;
  amount?: number;
  unit?: string;
  costCents?: number;
  pricing?: AiUsagePricing;
  metadata?: JsonMap;
  logOutputTokens?: boolean;
}

export function buildWorkerAiUsageEvent(
  input: WorkerAiUsageInput,
): WorkerAiUsageEvent {
  const event = priceAiUsageEvent(buildPricedAiUsageLedgerEvent(input, { fallback: input.pricing }));
  return input.id === undefined ? event : { ...event, id: input.id };
}

export function hasWorkerAiUsage(event: WorkerAiUsageEvent): boolean {
  return hasAiUsageLedgerTokens(event);
}

/** Recording goes through `PipelineUsageEventLedger`; this only formats the log line. */
export function logWorkerAiUsage(
  event: WorkerAiUsageEvent,
  options: { includeOutputTokens?: boolean } = {},
): void {
  console.log(formatAiUsageConsoleLog(event, options));
}
