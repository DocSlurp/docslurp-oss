import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { DISTINCT_TEST_PRICING, installTestPricing, PAGE_CHARGE_METRICS, TEST_PAGE_CREDITS, type PageMode } from "@docslurp/shared";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { billLockedMaterializedPages, lockPageRows, recordMaterializedPageFee } from "../db/page-base-fee.js";
import { Store } from "../db/store.js";
import { OPTION_PAGE_CLASS_SLOT, pinMaterializingRunOptionPageClass } from "../pipeline/option-page-class.js";
import { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * On-demand (deferred) indexing under flat per-option pricing: a page materialized by a query or backfill run bills like a
 * page of a full run, once, at the materializing run's option class, whatever read it. Against a migrated database.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let store: Store;
let sql: Sql;
const price = TEST_PAGE_CREDITS;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@example.com');
    insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o1', 'Org', 'org', 'u1', 100000);
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W');
    insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents)
      values (100, 'up', 'o1', 'u1', 'w', 'upload', 'processing', 'extract', '{"indexingMode":"map"}', 1);
    insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, indexing_mode, page_count_source)
      values ('d1', 'o1', 'u1', 'w', 'up', 'c.pdf', 'application/pdf', 'k3', 'processing', 400, 'map', 'counted');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  store = new Store(`postgres://postgres@127.0.0.1:${served.port}/postgres`, 60_000, { poolMax: 1 });
  sql = (store as unknown as { sql: Sql }).sql;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
}, 120_000);

afterAll(async () => {
  await store?.close();
  await server?.stop();
  await db?.close();
});

beforeEach(() => installTestPricing(DISTINCT_TEST_PRICING));

let seq = 0;
let nextPage = 1;
/** A materialize run pinned to `pageClass` (null: no pin written; "0": per-read). */
async function run(pageClass: PageMode | "0" | null, pipeline: Record<string, unknown> = {}): Promise<string> {
  seq += 1;
  const id = `mat-${seq}`;
  await db.query(
    `insert into project_runs (monthly_reservation_cents, id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, artifacts)
     values (100, $1, 'o1', 'u1', 'w', 'materialize', 'processing', 'materialize', $2, 1, $3)`,
    [id, JSON.stringify(pipeline), JSON.stringify(pageClass ? { [OPTION_PAGE_CLASS_SLOT]: pageClass } : {})]);
  return id;
}
/** Fresh pages of d1 no run has decided. */
const pages = (n: number) => Array.from({ length: n }, () => nextPage++);
const ledgerFor = (runId: string, pageClass: PageMode | null) => {
  const ledger = new PipelineUsageEventLedger();
  ledger.runId = runId;
  ledger.optionPageClass = () => pageClass;
  return ledger;
};
const modelRead = (ledger: PipelineUsageEventLedger, pageNumber: number, outputTokens = 800) => ledger.enqueue({
  provider: "openrouter", model: "vision/a", metric: "page-analysis", amount: 0, unit: "tokens", costCents: 0.2,
  inputTokens: 1_500, outputTokens, metadata: { documentId: "d1", pageNumber },
});
async function charges(runId: string) {
  const { rows } = await db.query<{ id: string; metric: string; cost: number; option_class: string | null; amount: number }>(
    `select id, metric, cost_cents::float8 as cost, metadata ->> 'optionClass' as option_class, amount::float8 as amount
     from usage_events where run_id = $1 and metric = any($2::text[]) order by id`, [runId, [...PAGE_CHARGE_METRICS]]);
  return rows;
}
const total = (rows: Array<{ cost: number }>) => rows.reduce((sum, row) => sum + row.cost, 0);
const decide = async (runId: string, lock: number[], args: { requested: number[]; ledger?: PipelineUsageEventLedger; modelReads?: Map<number, number> }) =>
  await sql.begin(async (tx) => {
    await lockPageRows(tx as never, "d1", lock);
    return await billLockedMaterializedPages(tx as never, { runId, documentId: "d1", moved: args.requested.length ? null : new Set(), ...args });
  });

describe("materialized pages bill the run's option class", () => {
  for (const pageClass of ["fast", "ocr", "rich"] as const) {
    it(`${pageClass}: text-layer pages, an OCR read, a model read and a token-heavy read each bill one ${pageClass} page, once`, async () => {
      const runId = await run(pageClass);
      const [text1, text2, ocrPage, visionPage, longPage] = pages(5) as [number, number, number, number, number];
      const ledger = ledgerFor(runId, pageClass);
      ledger.chargeOcrPage({ documentId: "d1", pageNumber: ocrPage, readBy: "page-ocr" });
      modelRead(ledger, visionPage);
      modelRead(ledger, longPage, 12_000);
      const all = [text1, text2, ocrPage, visionPage, longPage];
      await recordMaterializedPageFee(sql, runId, "d1", all, { ledger });
      // A retried fee write, and a second request for the same pages, add nothing.
      expect(await recordMaterializedPageFee(sql, runId, "d1", all, { ledger })).toBe(0);
      expect(await recordMaterializedPageFee(sql, runId, "d1", all)).toBe(0);
      const rows = await charges(runId);
      expect(rows).toHaveLength(5);
      expect(rows.every((row) => row.option_class === pageClass && row.amount === 1)).toBe(true);
      for (const row of rows) expect(row.cost).toBeCloseTo(price[pageClass], 9);
      expect(total(rows)).toBeCloseTo(5 * price[pageClass], 9);
      const [spent] = (await db.query<{ spent: number }>(`select spent_cents::float8 as spent from project_runs where id = $1`, [runId])).rows;
      expect(spent!.spent).toBeCloseTo(5 * price[pageClass], 9);
    });
  }

  it("a page another run decided is never charged again, whatever the second run's option", async () => {
    const auto = await run("ocr");
    const smartest = await run("rich");
    const shared = pages(2);
    await recordMaterializedPageFee(sql, auto, "d1", shared);
    expect(await recordMaterializedPageFee(sql, smartest, "d1", shared)).toBe(0);
    expect(total(await charges(auto))).toBeCloseTo(2 * price.ocr, 9);
    expect(await charges(smartest)).toEqual([]);
  });

  it("another run's recorded model read bills one option page, not Rich by output", async () => {
    const auto = await run("ocr");
    const [page] = pages(1) as [number];
    await db.query(`insert into document_page_states (document_id, page_number, model_read_run, model_read_pages) values ('d1', $1, 'up', 4)`, [page]);
    await recordMaterializedPageFee(sql, auto, "d1", [page]);
    const rows = await charges(auto);
    expect(rows.map((row) => [row.metric, row.amount, row.option_class])).toEqual([["ingest-page-rich", 1, "ocr"]]);
    expect(rows[0]!.cost).toBeCloseTo(price.ocr, 9);
  });

  it("a model read of a page a cheaper option decided adds the difference up to this run's option price, once; a cheaper or equal option adds nothing", async () => {
    const text = await run("fast");
    const [page] = pages(1) as [number];
    await recordMaterializedPageFee(sql, text, "d1", [page]);
    await db.query(`update document_page_states set state = 'indexed' where document_id = 'd1' and page_number = $1`, [page]);
    const smartest = await run("rich");
    await decide(smartest, [page], { requested: [], modelReads: new Map([[page, 6]]) });
    await decide(smartest, [page], { requested: [], modelReads: new Map([[page, 6]]) });
    const upgrade = await charges(smartest);
    expect(upgrade.map((row) => row.id)).toEqual([`rich-upgrade:d1:${page}`]);
    expect(upgrade[0]!.cost).toBeCloseTo(price.rich - price.fast, 9);
    expect(total(await charges(text)) + total(upgrade)).toBeCloseTo(price.rich, 9);

    // An Auto page read again by a Text run: Text is cheaper, so nothing is added.
    const auto = await run("ocr");
    const [second] = pages(1) as [number];
    await recordMaterializedPageFee(sql, auto, "d1", [second]);
    await db.query(`update document_page_states set state = 'indexed' where document_id = 'd1' and page_number = $1`, [second]);
    const cheaper = await run("fast");
    await decide(cheaper, [second], { requested: [], modelReads: new Map([[second, 1]]) });
    expect(total(await charges(cheaper))).toBe(0);
  });

  it("a run without the pin (per-read pricing) bills materialized pages as before: Fast unread, Rich by output", async () => {
    const perRead = await run("0");
    const [textPage, longPage] = pages(2) as [number, number];
    const ledger = ledgerFor(perRead, null);
    modelRead(ledger, longPage, 12_000);
    await recordMaterializedPageFee(sql, perRead, "d1", [textPage, longPage], { ledger });
    const rows = await charges(perRead);
    expect(rows.every((row) => row.option_class === null)).toBe(true);
    expect(rows.find((row) => row.metric === "ingest-page-fast")!.cost).toBeCloseTo(price.fast, 9);
    expect(total(rows.filter((row) => row.metric === "ingest-page-rich"))).toBeGreaterThan(price.rich);
  });
});

describe("pinning a materializing run", () => {
  const stateFor = (id: string, pipeline: Record<string, unknown>, artifacts: Record<string, string> = {}) => {
    const values = new Map(Object.entries(artifacts));
    return { artifactLedger: { read: (key: string) => values.get(key), record: (key: string, value: string) => { values.set(key, value); } }, run: { id, pipeline: pipeline as never } };
  };
  const stored = async (id: string) => (await db.query<{ pin: string | null }>(`select artifacts ->> $2 as pin from project_runs where id = $1`, [id, OPTION_PAGE_CLASS_SLOT])).rows[0]!.pin;
  const yes = async () => true;
  const AUTO = { quality: "auto", readScans: true };

  it("pins the run's option class once: the first writer wins and later ranges read it", async () => {
    const id = await run(null);
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(id, AUTO), yes, PAGE_CHARGE_METRICS, {})).toBe("ocr");
    expect(await stored(id)).toBe("ocr");
    // A second range with a stale view (fleet check now failing, or the switch off) reads the stored pin.
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(id, AUTO), async () => false, PAGE_CHARGE_METRICS, {})).toBe("ocr");
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(id, AUTO), yes, PAGE_CHARGE_METRICS, { DOCSLURP_OPTION_PAGE_PRICING: "off" })).toBe("ocr");
    expect(await stored(id)).toBe("ocr");
  });

  it("keeps per-read pricing when the fleet is not ready, the switch is off, or the run already charged a page", async () => {
    const notReady = await run(null);
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(notReady, AUTO), async () => false, PAGE_CHARGE_METRICS, {})).toBeNull();
    expect(await stored(notReady)).toBe("0");
    const failing = await run(null);
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(failing, AUTO), async () => { throw new Error("registry"); }, PAGE_CHARGE_METRICS, {})).toBeNull();
    const off = await run(null);
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(off, AUTO), yes, PAGE_CHARGE_METRICS, { DOCSLURP_OPTION_PAGE_PRICING: "off" })).toBeNull();
    expect(await stored(off)).toBe("0");
    // A run an earlier release started and billed: its next range must not switch rules.
    const billed = await run(null);
    await recordMaterializedPageFee(sql, billed, "d1", pages(1));
    expect(await pinMaterializingRunOptionPageClass(sql, stateFor(billed, AUTO), yes, PAGE_CHARGE_METRICS, {})).toBeNull();
    expect(await stored(billed)).toBe("0");
  });
});
