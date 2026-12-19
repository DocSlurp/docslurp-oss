// Types for artifact-refs-backfill.mjs (plain JS so it runs from the app image without a build step).
import type { FoldedIndexSettings, QueryClient } from "./folded-search-index.mjs";

export type FileProxyIndexState = { state: "missing" | "valid" | "invalid"; bytes: number };
export type BackfillSettings = { batch: number; pauseMs: number; lockTimeoutMs: number; attempts: number; analyzeEvery: number };
export declare const FILE_PROXY_INDEXES: ReadonlyArray<{ name: string; table: string; definition: string }>;
export declare function backfillSettings(env?: Record<string, string | undefined>): BackfillSettings;
export declare function fileProxyIndexStates(client: QueryClient): Promise<Record<string, FileProxyIndexState>>;
export declare function ensureFileProxyIndexes(
  client: QueryClient,
  options?: { settings?: FoldedIndexSettings; log?: (message: string) => void; sleep?: (ms: number) => Promise<void>; dryRun?: boolean },
): Promise<{ action: "busy" } | { action: "done"; indexes: Record<string, { action: string; bytes?: number; ms?: number; state?: string }> }>;
export declare function backfillStatus(client: QueryClient): Promise<{ pendingRuns: number; refsEstimate: number; refsBytes: number }>;
export declare function backfillArtifactRefs(
  client: QueryClient,
  options?: { settings?: BackfillSettings; log?: (message: string) => void; sleep?: (ms: number) => Promise<void>; dryRun?: boolean; maxRuns?: number },
): Promise<
  | { action: "busy" }
  | { action: "dry-run"; pendingRuns: number; refsEstimate: number; refsBytes: number }
  | { action: "backfilled"; runs: number; inserted: number; ms: number }
>;
export declare function assertTableOwner(client: QueryClient, tables: readonly string[]): Promise<void>;
