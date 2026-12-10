import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMigratedPostgres } from "../test/migrated-postgres.js";
import { DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS, cachedDocumentStageOcrBacklogPages, documentStageOcrBacklogPages, queuedRunPageTaskCount, queuedRunPageTasks, runBacklogPages } from "../db/page-task-store.js";
import { computeSpendCents } from "../db/compute-fleet-store.js";

let sql: ReturnType<typeof postgres>, stop: () => Promise<void>;
beforeAll(async () => {
  const db = await startMigratedPostgres();
  stop = db.stop;
  sql = postgres(db.url, { max: 1, prepare: false, onnotice: () => {} });
  await sql`insert into "user" (id, name, email) values ('u1', 'U', 'u1@example.com')`;
  for (const org of ["org-a", "org-b"]) {
    await sql`insert into organizations (id, name, slug, created_by_user_id) values (${org}, ${org}, ${org}, 'u1')`;
    await sql`insert into projects (id, org_id, user_id, name) values (${`p-${org}`}, ${org}, 'u1', 'P')`;
    await sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline)
      values (100, ${`run-${org}`}, ${org}, 'u1', ${`p-${org}`}, 'bulk-upload', 'processing', 'vision-extract', '{}')`;
    await sql`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status)
      values (${`doc-${org}`}, ${org}, 'u1', ${`p-${org}`}, ${`run-${org}`}, 'a.pdf', 'application/pdf', 'k', 'processing')`;
  }
  const tasks = (org: string, statuses: string[]) => statuses.map((status, i) => ({ run_id: `run-${org}`, document_id: `doc-${org}`, page_number: i + 1, status }));
  await sql`insert into page_work_tasks ${sql([...tasks("org-a", ["queued", "queued", "queued", "processing", "completed"]), ...tasks("org-b", ["queued"])], "run_id", "document_id", "page_number", "status")}`;
  // These runs' documents are through extract-markdown: no document-stage OCR is left for them.
  for (const org of ["org-a", "org-b"]) {
    await sql`insert into document_run_stage_states (run_id, document_id, stage_name, status) values (${`run-${org}`}, ${`doc-${org}`}, 'extract-markdown', 'completed')`;
  }
}, 120_000);
afterAll(async () => { await sql?.end(); await stop?.(); });

describe("run backlog store", () => {
  it("counts only the run's queued page tasks", async () => {
    expect(await queuedRunPageTaskCount(sql, { orgId: "org-a", runId: "run-org-a" })).toEqual({ owned: true, queued: 3 });
    expect(await queuedRunPageTaskCount(sql, { orgId: "org-b", runId: "run-org-b" })).toEqual({ owned: true, queued: 1 });
  });

  it("reads 0 for a run of another organization or an unknown run", async () => {
    expect(await queuedRunPageTaskCount(sql, { orgId: "org-b", runId: "run-org-a" })).toEqual({ owned: false, queued: 0 });
    expect(await queuedRunPageTasks(sql, { orgId: "org-b", runId: "run-org-a" })).toBe(0);
    expect(await queuedRunPageTasks(sql, { orgId: "org-a", runId: "missing" })).toBe(0);
  });

  it("refuses an empty or oversized scope", async () => {
    await expect(queuedRunPageTasks(sql, { orgId: "", runId: "run-org-a" })).rejects.toThrow("Invalid run backlog scope");
    await expect(queuedRunPageTasks(sql, { orgId: "org-a", runId: "x".repeat(201) })).rejects.toThrow("Invalid run backlog scope");
  });

  it("is served by the (run_id, status) index", async () => {
    await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      const plan = await tx.unsafe(`explain select 1 from page_work_tasks t where t.run_id = 'run-org-a' and t.status = 'queued'`);
      expect(JSON.stringify(plan)).toMatch(/page_work_tasks_(pending|status_run)_idx/);
    });
  });
});

describe("document-stage OCR backlog", () => {
  // Fleet-wide pages that extract-markdown's OCR may still read: Fastest runs' PDFs and images not yet through it.
  const run = async (id: string, org: string, pipeline: Record<string, unknown>, status = "processing") =>
    sql`insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline)
      values (100, ${id}, ${org}, 'u1', ${`p-${org}`}, 'bulk-upload', ${status}, 'extract-markdown', ${sql.json(pipeline as never)})`;
  const doc = async (id: string, org: string, runId: string, mimeType: string, pages: number, status = "processing", intake: number | null = null) =>
    sql`insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, intake_page_count)
      values (${id}, ${org}, 'u1', ${`p-${org}`}, ${runId}, 'f', ${mimeType}, 'k', ${status}, ${pages}, ${intake})`;
  const stage = async (runId: string, documentId: string, status: string) =>
    sql`insert into document_run_stage_states (run_id, document_id, stage_name, status) values (${runId}, ${documentId}, 'extract-markdown', ${status})`;

  beforeAll(async () => {
    // Fastest (Auto, ocr rung; an empty pipeline is the default) in org-a and org-c.
    await run("ocr-a", "org-a", {});
    await doc("scan-a", "org-a", "ocr-a", "application/pdf", 3000);
    await doc("intake-a", "org-a", "ocr-a", "application/pdf", 0, "queued", 40); // not counted yet: intake's count
    await doc("img-a", "org-a", "ocr-a", "image/png", 1);
    await doc("extracting-a", "org-a", "ocr-a", "application/pdf", 200);
    await stage("ocr-a", "extracting-a", "processing"); // still in extract-markdown: still to come
    await doc("done-a", "org-a", "ocr-a", "application/pdf", 500);
    await stage("ocr-a", "done-a", "completed");
    await doc("failed-a", "org-a", "ocr-a", "application/pdf", 700);
    await stage("ocr-a", "failed-a", "failed");
    await doc("cancelled-a", "org-a", "ocr-a", "application/pdf", 900, "cancelled");
    // A run past extract-markdown: its documents stay in flight (vision, indexing) but have no OCR left.
    await run("past-a", "org-a", {});
    await doc("past-doc", "org-a", "past-a", "application/pdf", 10_000);
    await sql`insert into project_run_stage_states (run_id, stage_name, status) values ('past-a', 'extract-markdown', 'completed')`;
    await doc("docx-a", "org-a", "ocr-a", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 50);
    await sql`insert into organizations (id, name, slug, created_by_user_id) values ('org-c', 'org-c', 'org-c', 'u1')`;
    await sql`insert into projects (id, org_id, user_id, name) values ('p-org-c', 'org-c', 'u1', 'P')`;
    await run("ocr-c", "org-c", { quality: "auto", ladder: { maxRung: "ocr" } }, "queued");
    await doc("scan-c", "org-c", "ocr-c", "application/pdf", 2000, "queued");
    // Not document-stage OCR: Smartest (vision reads scans), Fast, Auto capped at fast, a zero above-fast share, a finished run.
    await run("smartest-a", "org-a", { quality: "auto", ladder: { maxRung: "intelligent" } });
    await doc("scan-smartest", "org-a", "smartest-a", "application/pdf", 10_000);
    await run("fast-a", "org-a", { quality: "fast" });
    await doc("scan-fast", "org-a", "fast-a", "application/pdf", 10_000);
    await run("capped-a", "org-a", { quality: "auto", ladder: { maxRung: "fast" } });
    await doc("scan-capped", "org-a", "capped-a", "application/pdf", 10_000);
    await run("share-a", "org-a", { quality: "auto", ladder: { maxRung: "ocr", maxEscalationShare: { aboveFast: 0 } } });
    await doc("scan-share", "org-a", "share-a", "application/pdf", 10_000);
    // Legacy rows: a parserPlaybook `fast` row reads no scan; the retired `good` is Auto, whose unset rung is `ocr`.
    await run("playbook-a", "org-a", { parserPlaybook: "fast" });
    await doc("scan-playbook", "org-a", "playbook-a", "application/pdf", 10_000);
    await run("good-a", "org-a", { quality: "good", ladder: { maxRung: "ocr" } });
    await doc("scan-good", "org-a", "good-a", "application/pdf", 7);
    await run("finished-a", "org-a", {}, "completed");
    await doc("scan-finished", "org-a", "finished-a", "application/pdf", 10_000);
  });

  const expected = 3000 + 40 + 1 + 200 + 2000 + 7;

  it("counts Fastest runs' PDF and image pages not yet through extract-markdown, across organizations", async () => {
    expect(await documentStageOcrBacklogPages(sql)).toBe(expected);
  });

  it("adds them to the run's own queued page tasks in the bound hint", async () => {
    expect(await queuedRunPageTasks(sql, { orgId: "org-a", runId: "run-org-a" }, () => 1e12)).toBe(3 + expected);
    expect(await runBacklogPages(sql, { orgId: "org-c", runId: "ocr-c" }, () => 2e12)).toBe(expected);
    // A Fastest scan alone clears the 5,000-page cold-start floor although no run has a page task.
    expect(await runBacklogPages(sql, { orgId: "org-a", runId: "ocr-a" }, () => 3e12)).toBeGreaterThanOrEqual(5000);
  });

  it("never answers for a run of another organization", async () => {
    expect(await runBacklogPages(sql, { orgId: "org-c", runId: "ocr-a" }, () => 4e12)).toBe(0);
    expect(await runBacklogPages(sql, { orgId: "org-a", runId: "ocr-c" }, () => 4e12)).toBe(0);
  });

  it("reads once per window per client", async () => {
    let now = 5e12;
    expect(await cachedDocumentStageOcrBacklogPages(sql, () => now)).toBe(expected);
    await doc("late-a", "org-a", "ocr-a", "application/pdf", 10);
    now += DOCUMENT_STAGE_OCR_BACKLOG_CACHE_MS - 1;
    expect(await cachedDocumentStageOcrBacklogPages(sql, () => now)).toBe(expected);
    now += 1;
    expect(await cachedDocumentStageOcrBacklogPages(sql, () => now)).toBe(expected + 10);
    await sql`delete from documents where id = 'late-a'`;
  });
});

describe("compute spend", () => {
  beforeAll(async () => {
    const event = (org: string, provider: string, model: string, metric: string, cents: number, ageSeconds: number) =>
      sql`insert into usage_events (id, user_id, org_id, project_id, run_id, provider, model, metric, amount, unit, cost_cents, created_at)
        values (gen_random_uuid()::text, 'u1', ${org}, ${`p-${org}`}, ${`run-${org}`}, ${provider}, ${model}, ${metric}, ${cents}, 'cent', ${cents},
          now() - (${ageSeconds} * interval '1 second'))`;
    await event("org-a", "host-x", "reader-1", "sandbox_compute", 10, 60);
    await event("org-b", "host-x", "reader-1", "sandbox_compute", 5.5, 1800);
    await event("org-a", "host-x", "reader-1", "sandbox_compute", 100, 7200);
    await event("org-a", "host-x", "reader-2", "sandbox_compute", 40, 60);
    await event("org-a", "host-y", "reader-1", "sandbox_compute", 40, 60);
    await event("org-a", "host-x", "reader-1", "pages", 40, 60);
    await event("org-b", "host-x", "reader-1", "sandbox_compute", -50, 60);
  });

  it("sums one provider and model's sandbox compute across organizations within the window", async () => {
    expect(await computeSpendCents(sql, { provider: "host-x", model: "reader-1", sinceSeconds: 3600 })).toBeCloseTo(15.5);
    expect(await computeSpendCents(sql, { provider: "host-x", model: "reader-1", sinceSeconds: 600 })).toBeCloseTo(10);
    expect(await computeSpendCents(sql, { provider: "host-z", model: "reader-1", sinceSeconds: 3600 })).toBe(0);
  });

  it("refuses an invalid query", async () => {
    for (const query of [{ provider: "", model: "m", sinceSeconds: 60 }, { provider: "p'; drop", model: "m", sinceSeconds: 60 },
      { provider: "p", model: "m", sinceSeconds: 0 }, { provider: "p", model: "m", sinceSeconds: 86_401 }, { provider: "p", model: "m", sinceSeconds: 1.5 }]) {
      await expect(computeSpendCents(sql, query)).rejects.toThrow("Invalid compute spend query");
    }
  });

  it("is served by the sandbox compute partial index", async () => {
    await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      const plan = await tx.unsafe(`explain select coalesce(sum(cost_cents), 0) from usage_attribution
        where metric = 'sandbox_compute' and provider = 'host-x' and model = 'reader-1' and created_at > now() - interval '1 hour'`);
      expect(JSON.stringify(plan)).toContain("usage_events_sandbox_compute_created_idx");
    });
  });
});
