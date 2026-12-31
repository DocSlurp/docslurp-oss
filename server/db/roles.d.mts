// Types for roles.mjs (plain JS so migrate.mjs can load it without a build step).
export type DbRoles = { owner: string; app: string; worker: string; backup: string };
export type WorkerTableSpec = {
  /** Installed only with optional spatial migrations. */
  optional?: boolean;
  /** Whether to auto-grant serial/identity sequences owned by this table when INSERT is granted (default true). */
  grantSequences?: boolean;
  privileges: readonly string[];
  columns?: Readonly<Record<string, readonly string[]>>;
  evidence: string;
};
export declare const DEFAULT_DB_ROLES: Readonly<DbRoles>;
export declare const WORKER_TABLES: Readonly<Record<string, WorkerTableSpec>>;
/** SECURITY DEFINER functions a runtime role may reach (equal to @docslurp/shared RUNTIME_SECURITY_DEFINER_ALLOWLIST). */
export declare const RUNTIME_SECURITY_DEFINER_ALLOWLIST: readonly string[];
export declare const WORKER_DENIED_TABLES: Readonly<Record<string, string>>;
export declare function quoteIdent(name: string): string;
export declare function roleGrantStatements(options: {
  owner: string;
  roles?: DbRoles;
  present: readonly string[];
  relations: readonly string[];
  sequences?: Readonly<Record<string, string>>;
  migrationsTable?: boolean;
  migrationLedger?: boolean;
  nativeSchema?: boolean;
  /** Optional table -> column names map used to drop grants for columns not yet present. */
  columns?: Readonly<Record<string, readonly string[]>> | null;
  /** write_run_artifacts and the two reference triggers exist (20261217T2101). */
  artifactRefWriters?: boolean;
}): string[];
type QueryClient = { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> };
export declare function reconcileRoleGrants(client: QueryClient, options?: { roles?: DbRoles; log?: (line: string) => void }): Promise<string[]>;
export declare function assertMigrationOwner(client: QueryClient): Promise<string>;
