import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ render: vi.fn(), persist: vi.fn() }));
vi.mock("../pipeline/pdf-asset-cache.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PdfRasterCache: class { renderSelectedPages = mocks.render; },
  PdfSourceCache: class { async clear() {} },
}));
vi.mock("../db/usage-event-store.js", () => ({ persistScopedUsageEvents: mocks.persist }));

import { renderDocumentPage } from "../deferred/render-page.js";

type Sql = postgres.Sql<Record<string, unknown>>;

// Real Postgres: OSS CI's native job runs this with NATIVE_PG_TESTS=1 and a migrated DATABASE_URL.
const url = process.env.NATIVE_PG_TESTS === "1" ? process.env.DATABASE_URL : undefined;

/**
 * A page render writes its slot into a completed run under the document's lock. It takes the run row first, as a
 * checkpoint or stage completion does (run, then document): the other order deadlocks with them.
 */
describe.skipIf(!url)("page render lock order", () => {
  const prefix = "renderlock";
  const run = `${prefix}-run`;
  const doc = `${prefix}-doc`;
  const org = `${prefix}-org`;
  const project = `${prefix}-ws`;
  let pg: Sql;
  const document = { id: doc, runId: run, userId: "lock-u1", status: "completed", mimeType: "application/pdf", pageCount: 1 };
  const deps = () => ({ store: { stageSql: pg, loadDocument: async () => document }, runner: {}, storage: {} }) as never;

  const wipe = async () => {
    await pg`delete from project_runs where id = ${run}`;
    await pg`delete from documents where id = ${doc}`;
    await pg`delete from projects where id = ${project}`;
    await pg`delete from organizations where id = ${org}`;
  };

  beforeAll(async () => {
    pg = postgres(url!, { max: 4, prepare: false, onnotice: () => undefined }) as unknown as Sql;
  });

  afterAll(async () => {
    await wipe().catch(() => undefined);
    await pg?.end();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("DOCSLURP_BILL_COMPUTE", "false");
    vi.stubEnv("DOCSLURP_BILL_STORAGE", "false");
    await wipe();
    await pg`insert into "user" (id, name, email) values ('lock-u1', 'U', 'lock-u1@example.com') on conflict do nothing`;
    await pg`insert into organizations (id, name, slug, created_by_user_id, credit_balance_cents) values (${org}, 'R', ${org}, 'lock-u1', 1000000)`;
    await pg`insert into projects (id, org_id, user_id, name) values (${project}, ${org}, 'lock-u1', 'W')`;
    await pg`insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, artifacts, total_documents)
      values (${run}, ${org}, 'lock-u1', ${project}, 'bulk-upload', 'completed', 'completed', '{}', '{}', 1)`;
    await pg`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count)
      values (${doc}, ${org}, 'lock-u1', ${project}, ${run}, 'a.pdf', 'application/pdf', 'k/render', 'completed', 1)`;
    mocks.render.mockResolvedValue([{ artifactUri: "s3://b/lock-u1/renderlock-run/page-1.webp", cacheHit: false }]);
  });

  it("a render racing a transaction that holds the run row, then takes the document, never deadlocks (R16 MED-1)", async () => {
    const checkpoint = await pg.reserve();
    try {
      // A checkpoint's order: the run row (FOR NO KEY UPDATE), then the document it completes.
      await checkpoint`begin`;
      await checkpoint`set local lock_timeout = '10s'`;
      await checkpoint`select id from project_runs where id = ${run} for no key update`;
      const render = renderDocumentPage(deps(), { documentId: doc, runId: run, pageNumber: 1, quality: "reader" })
        .then(() => "done", (error: { code?: string; message?: string }) => error.code ?? error.message ?? "error");
      expect(await Promise.race([render, new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 500))])).toBe("waiting");
      // The render waits on the run row without holding the document.
      const touched = await checkpoint`update documents set updated_at = now() where id = ${doc}`
        .then(() => "done", (error: { code?: string }) => error.code ?? "error");
      await checkpoint`commit`.catch(() => undefined);
      expect({ touched, render: await render }).toEqual({ touched: "done", render: "done" });
    } finally {
      await checkpoint`rollback`.catch(() => undefined);
      checkpoint.release();
    }
    const [row] = await pg<{ artifacts: Record<string, string> }[]>`select artifacts from project_runs where id = ${run}`;
    expect(Object.values(row!.artifacts)).toContain("s3://b/lock-u1/renderlock-run/page-1.webp");
    expect(await pg`select uri, active from document_artifact_refs where document_id = ${doc} order by slot`)
      .toEqual([{ uri: "s3://b/lock-u1/renderlock-run/page-1.webp", active: true }, { uri: "s3://b/lock-u1/renderlock-run/page-1.webp", active: true }]);
  }, 30_000);
});
