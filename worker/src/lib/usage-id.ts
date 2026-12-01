import { createHash } from "node:crypto";

type UsageKey = string | number | null;

/** Identify a logical unit by stable keys, independently of worker or activity attempt. */
export function workerUsageId(...keys: readonly UsageKey[]): string {
  return `worker-usage:${createHash("sha256").update(JSON.stringify(keys)).digest("hex")}`;
}
