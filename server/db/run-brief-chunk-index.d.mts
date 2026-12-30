export declare const INDEX_NAME: string;
export type BriefChunkIndexStateValue = "missing" | "valid" | "invalid" | "mismatched";
export type BriefChunkIndexAction = "present" | "built" | "dry-run" | "busy";
type QueryClient = { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> };
export declare function briefChunkIndexState(
  client: QueryClient,
): Promise<{ state: BriefChunkIndexStateValue; bytes: number; keys: string[] }>;
export declare function ensureBriefChunkIndex(
  client: QueryClient,
  options?: {
    settings?: { lockTimeoutMs: number; attempts: number; retryDelayMs: number; maintenanceWorkMem: string };
    log?: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
    dryRun?: boolean;
  },
): Promise<{ action: BriefChunkIndexAction; ready: boolean; bytes?: number; ms?: number; state?: BriefChunkIndexStateValue }>;
