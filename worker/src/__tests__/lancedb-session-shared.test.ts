import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { connectLanceDb, workerLanceSession } from "../stages/lancedb-connection.js";

const dir = await mkdtemp(path.join(tmpdir(), "docslurp-lance-session-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

// connect(uri, options, session) type-checks but ignores the session, so each connection had a private cache.
it("caches what every connection reads in the worker's one session", async () => {
  const { session } = workerLanceSession();
  let cached = session.sizeBytes();
  for (const project of ["a", "b"]) {
    const uri = path.join(dir, project);
    const writer = await connectLanceDb(uri);
    await writer.createTable("chunks", [{ id: "1", vector: [0, 1] }, { id: "2", vector: [1, 0] }]);
    const table = await (await connectLanceDb(uri)).openTable("chunks");
    expect(await table.query().toArray()).toHaveLength(2);
    expect(session.sizeBytes()).toBeGreaterThan(cached);
    cached = session.sizeBytes();
  }
});
