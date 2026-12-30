export declare const INDEX_NAME: string;
type QueryClient = { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> };
export declare function briefChunkIndexState(
  client: QueryClient,
): Promise<{ state: "missing" | "valid" | "invalid"; bytes: number; keys: string[] }>;
export declare function ensureBriefChunkIndex(
  client: QueryClient,
  options?: {
    settings?: { lockTimeoutMs: number; attempts: number; retryDelayMs: number; maintenanceWorkMem: string };
    log?: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
    dryRun?: boolean;
  },
): Promise<{ action: string; ready: boolean; bytes?: number; ms?: number; state?: string }>;
