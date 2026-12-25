import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { VectorNamespaceManager } from "@docslurp/shared";
import { connect } from "@lancedb/lancedb";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { drainDocumentCleanupQueue } from "../db/superseded-purge.js";
import type { VectorBackendRecord } from "../stages/embedding-runtime.js";
import * as lanceMaintenance from "../stages/lancedb-maintenance.js";
import { lanceTableKey } from "../stages/lancedb-write-queue.js";
import { writeLanceDbRecords } from "../stages/lancedb-writer.js";
import type { ArtifactStore } from "../tools/storage.js";

// Real Postgres: the lease is taken on a second connection beside the open cleanup transaction (PGlite serves one).
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!url)("a cleanup's LanceDB delete under the table's write lease", () => {
  let pg: postgres.Sql<Record<string, unknown>>;
  let root: string;

  const wipe = async () => {
    await pg`delete from document_cleanup_queue where org_id = 'purgelease-org'`;
    await pg`delete from vector_index_tables where lance_uri like ${`${root}%`}`;
    await pg`delete from projects where id = 'purgelease-ws'`;
    await pg`delete from organizations where id = 'purgelease-org'`;
    await pg`delete from "user" where id = 'purgelease-user'`;
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "purge-lease-"));
    pg = postgres(url!, { max: 4, prepare: false, onnotice: () => undefined });
    await wipe();
    await pg`insert into "user" (id, name, email) values ('purgelease-user', 'U', 'purgelease@example.com')`;
    await pg`insert into organizations (id, name, slug, created_by_user_id) values ('purgelease-org', 'O', 'purgelease-org', 'purgelease-user')`;
    await pg`insert into projects (id, org_id, user_id, name) values ('purgelease-ws', 'purgelease-org', 'purgelease-user', 'W')`;
  });

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await pg?.end();
    await rm(root, { recursive: true, force: true });
  });

  it("waits for the table's writer, deletes, releases the lease and leaves compaction to the maintenance sweep", async () => {
    const { uri, table } = VectorNamespaceManager.getEmbeddingLocation(root, "purgelease-org", "purgelease-ws", "model/x", 4);
    const key = lanceTableKey(uri, table);
    await writeLanceDbRecords(uri, table, ["purgelease-old", "purgelease-kept"].map((documentId) => ({
      id: `${documentId}-0`, documentId, chunkIndex: 0, text: documentId, vector: [1, 2, 3, 4], metadata: { documentId },
    })) as unknown as VectorBackendRecord[]);
    await pg`
      insert into document_cleanup_queue (document_id, org_id, user_id, project_id, run_id, source_key,
        delete_source, keep_shared_artifacts, vector_targets, artifact_uris, kg_node_ids)
      values ('purgelease-old', 'purgelease-org', 'purgelease-user', 'purgelease-ws', null, null, false, false,
        '[{"backend":"lancedb","embeddingModel":"model/x","dimension":4}]'::jsonb, '{}', '{}')`;
    await pg`insert into vector_index_tables (table_key, lance_uri, lance_table, write_holder, write_expires_at)
      values (${key}, ${uri}, ${table}, 'drainer', now() + interval '1 second')
      on conflict (table_key) do update set write_holder = excluded.write_holder, write_expires_at = excluded.write_expires_at`;
    const maintain = vi.spyOn(lanceMaintenance, "requestLanceDbMaintenance");
    const storage = { bucket: "bucket", listPrefix: async () => [], deletePrefix: async () => 0, deleteKeys: async () => undefined } as unknown as ArtifactStore;

    const began = performance.now();
    await drainDocumentCleanupQueue(pg, storage, { graceSeconds: 0, batchSize: 10, deleteSources: false, lancedbRoot: root });

    expect(performance.now() - began).toBeGreaterThan(700);
    expect(await pg`select 1 from document_cleanup_queue where document_id = 'purgelease-old'`).toHaveLength(0);
    const db = await connect(uri);
    const rows = await (await db.openTable(table)).query().select(["documentId"]).toArray();
    db.close();
    expect(rows.map((row) => row.documentId)).toEqual(["purgelease-kept"]);
    const [lease] = await pg`select write_holder, history_prune_due_at is not null as prune_due from vector_index_tables where table_key = ${key}`;
    expect(lease).toEqual({ write_holder: null, prune_due: true });
    expect(maintain).not.toHaveBeenCalled();
  }, 30_000);
});
