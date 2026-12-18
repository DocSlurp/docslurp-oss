import { describe, expect, it } from "vitest";

import { createMigratedDatabase, migrationNameProblems, readMigrationTags } from "../test/migrated-db.js";

describe("server/db/migrations file names", () => {
  it("are numbered (frozen) or UTC-timestamped, and apply in name order", () => {
    const tags = readMigrationTags();
    expect(migrationNameProblems(tags)).toEqual([]);
    expect(tags[0]).toBe("0000_current_schema");
    expect([...tags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(tags);
  });

  it("flags names the runner would refuse", () => {
    expect(migrationNameProblems(["0001_ok", "20261118T1443_ok", "2026-11-18_dashes", "20261118T1443_Upper", "notes"])).toEqual([
      "2026-11-18_dashes: expected NNNN_name (frozen) or YYYYMMDDTHHMM_name",
      "20261118T1443_Upper: expected NNNN_name (frozen) or YYYYMMDDTHHMM_name",
      "notes: expected NNNN_name (frozen) or YYYYMMDDTHHMM_name",
    ]);
  });
});

/** server/db/migrations is the only schema source: it must build a working database from nothing. */
describe("server/db/migrations", () => {
  it("applies in order from an empty database", async () => {
    const db = await createMigratedDatabase();
    const tables = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'",
    );
    const names = new Set(tables.rows.map((row) => row.table_name));
    for (const table of ["projects", "project_slugs", "documents", "project_corpus_stats", "document_cleanup_queue", "webhook_outbox", "chat_message_feedback", "budget_alerts"]) {
      expect(names, table).toContain(table);
    }
    const columns = await db.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'projects' and column_name in ('is_default', 'slug')",
    );
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual(["is_default", "slug"]);
    await db.close();
  }, 120_000);
});
