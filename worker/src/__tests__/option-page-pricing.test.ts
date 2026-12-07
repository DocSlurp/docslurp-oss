import type { PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  automaticCallValue,
  DISTINCT_TEST_PRICING,
  installTestPricing,
  optionPageClass,
  PAGE_CHARGE_METRICS,
  pipelineFieldsForQuality,
  runMeasuredPagesCredits,
  TEST_PAGE_CREDITS,
  type PageMode,
  type PricingProvider,
} from "@docslurp/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { chargeDocumentsFastStatement, FAST_PER_DOCUMENT_SLOT, PAGE_BILLING_RULES_SLOT, recordPageBaseFee } from "../db/page-base-fee.js";
import { Store } from "../db/store.js";
import { persistRunUsageEvents, runUsageEventStatements } from "../db/usage-event-store.js";
import { resolveWorkerCapabilities } from "../db/worker-capabilities.js";
import type { UsageEvent } from "../models.js";
import { OCR_PAGE_CLASS_SLOT } from "../pipeline/ocr-page-class.js";
import {
  marginPageClass,
  OPTION_PAGE_CLASS_SLOT,
  optionPagePricingConfigured,
  pinRunOptionPageClass,
  runOptionPageClass,
} from "../pipeline/option-page-class.js";
import { loadRunState } from "../pipeline/stage-execution.js";
import type { WorkflowState } from "../pipeline/pipeline.js";
import { createMigratedDatabase } from "../test/migrated-db.js";
import { serveOnRandomPort } from "../test/migrated-postgres.js";

/**
 * Flat per-option page pricing (owner decision 2026-12-05; pipeline/option-page-class.ts): every page of a run bills its
 * option's list class (Text fast, Auto ocr, Smartest rich) whatever read it, once, with no output-token units. Against a
 * migrated database (PGlite), so the 0185 settlement trigger, the per-document completion charge and retries all run.
 */
let db: PGlite;
let server: PGLiteSocketServer;
let url: string;

beforeAll(async () => {
  db = await createMigratedDatabase();
  await db.exec(`
    insert into "user"(id, name, email) values ('u1', 'A', 'a@example.com');
    insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o1', 'Org', 'org', 'u1', 100000);
    insert into organizations(id, name, slug, created_by_user_id, credit_balance_cents) values ('o2', 'Other', 'other', 'u1', 100000);
    insert into projects(id, org_id, user_id, name) values ('w', 'o1', 'u1', 'W');
    insert into projects(id, org_id, user_id, name) values ('w2', 'o2', 'u1', 'W2');
  `);
  const served = await serveOnRandomPort(db);
  server = served.server;
  url = `postgres://postgres@127.0.0.1:${served.port}/postgres`;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
}, 120_000);

afterAll(async () => {
  await server?.stop();
  await db?.close();
});

beforeEach(() => {
  installTestPricing(DISTINCT_TEST_PRICING);
});

async function withStore<T>(fn: (store: Store) => Promise<T>): Promise<T> {
  const store = new Store(url, 60_000, { poolMax: 1, runEvents: { flushMs: 120_000, maxBuffered: 20_000 } });
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}
const sqlOf = (store: Store) => (store as unknown as { sql: Parameters<typeof persistRunUsageEvents>[0]["client"] }).sql;

let seq = 0;
/** A run pinned to `pageClass` (null: per-read pricing) with one counted PDF of `pages` pages. */
async function seedRun(pageClass: PageMode | null, pages: number, options: { org?: string; perDocument?: boolean; pipeline?: Record<string, unknown> } = {}) {
  seq += 1;
  const runId = `opt-run-${seq}`;
  const documentId = `opt-doc-${seq}`;
  const org = options.org ?? "o1";
  const project = org === "o1" ? "w" : "w2";
  const artifacts = {
    [FAST_PER_DOCUMENT_SLOT]: options.perDocument === false ? "0" : "1",
    [PAGE_BILLING_RULES_SLOT]: "test",
    [OCR_PAGE_CLASS_SLOT]: "1",
    [OPTION_PAGE_CLASS_SLOT]: pageClass ?? "0",
  };
  await db.query(
    `insert into project_runs (id, org_id, user_id, project_id, kind, status, stage, pipeline, total_documents, execution_generation, artifacts, monthly_reservation_cents)
     values ($1, $2, 'u1', $3, 'upload', 'processing', 'embed', $5, 1, 'g1', $4, 1)`,
    [runId, org, project, JSON.stringify(artifacts), JSON.stringify(options.pipeline ?? {})],
  );
  await db.query(
    `insert into documents (id, org_id, user_id, project_id, run_id, filename, mime_type, source_key, status, page_count, page_count_source, intake_page_count)
     values ($1, $2, 'u1', $3, $4, 'f.pdf', 'application/pdf', $5, 'completed', $6, 'counted', $6)`,
    [documentId, org, project, runId, `raw/${documentId}`, pages],
  );
  return { runId, documentId, org };
}

/** A model call's usage event as a reader records it (provider cost only; the ledger adds the page charge). */
function read(metric: string, documentId: string, pageNumber: number, options: { model?: string; outputTokens?: number; outcome?: string } = {}): UsageEvent {
  return {
    provider: "openrouter", model: options.model ?? "vision/a", metric, amount: 0, unit: "tokens", costCents: 0.2,
    inputTokens: 1_500, outputTokens: options.outputTokens ?? 800,
    metadata: { documentId, pageNumber, ...(options.outcome ? { outcome: options.outcome } : {}) },
  };
}

type Reads = (state: WorkflowState, documentId: string) => void;

/** One activity: load the run, make the reads on a fresh ledger, persist its checkpoint (twice: a retried write). */
async function activity(runId: string, documentId: string, reads: Reads) {
  await withStore(async (store) => {
    const state = await loadRunState(store, runId);
    reads(state, documentId);
    const batch = state.usageLedger.checkpoint();
    await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: batch.events });
    await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: batch.events });
    batch.commit();
  });
}

/** The document completes: its per-document completion charge, twice (a retried completion). */
async function completeDocument(runId: string, documentId: string) {
  await withStore(async (store) => {
    for (let i = 0; i < 2; i += 1) {
      const state = await loadRunState(store, runId);
      const statement = chargeDocumentsFastStatement(sqlOf(store), state, { documentId }, { accrue: false });
      if (statement) await statement;
    }
  });
}

async function billed(runId: string): Promise<{ credits: number; byMetric: Record<string, number>; orgs: string[] }> {
  const { rows } = await db.query<{ metric: string; credits: string; orgs: string[] }>(
    `select metric, sum(cost_cents)::text as credits, array_agg(distinct org_id) as orgs from usage_events
     where run_id = $1 and metric = any($2::text[]) group by metric`, [runId, [...PAGE_CHARGE_METRICS]]);
  const byMetric = Object.fromEntries(rows.map((row) => [row.metric, Number(row.credits)]));
  return { credits: Object.values(byMetric).reduce((sum, value) => sum + value, 0), byMetric, orgs: [...new Set(rows.flatMap((row) => row.orgs))] };
}

const ocrRead: Reads = (state, documentId) => state.usageLedger.chargeOcrPage({ documentId, pageNumber: 1, readBy: "page-ocr" });
const visionRead: Reads = (state, documentId) => { state.usageLedger.enqueue(read("page-analysis", documentId, 2)); };
const tokenHeavyRead: Reads = (state, documentId) => { state.usageLedger.enqueue(read("page-analysis", documentId, 3, { outputTokens: 12_000 })); };
/** A Luna table re-read of a page a vision model already read: a second reader of the same page. */
const lunaReread: Reads = (state, documentId) => {
  state.usageLedger.enqueue(read("page-analysis", documentId, 2));
  state.usageLedger.enqueue(read("page-analysis", documentId, 2, { model: "openai/gpt-6-luna", outputTokens: 4_000 }));
};
/** An OCR read, then the hosted escalation (Rich) of the same page. */
const escalated: Reads = (state, documentId) => {
  state.usageLedger.chargeOcrPage({ documentId, pageNumber: 4, readBy: "page-ocr" });
  state.usageLedger.enqueue(read("ocr-escalation", documentId, 4));
};
/** An Auto table-region read of an OCR page (the page-analysis reader on a page OCR read). */
const tableRegion: Reads = (state, documentId) => {
  state.usageLedger.chargeOcrPage({ documentId, pageNumber: 5, readBy: "page-ocr" });
  state.usageLedger.enqueue(read("page-analysis", documentId, 5, { model: "openai/gpt-6-luna" }));
};
const failedRead: Reads = (state, documentId) => { state.usageLedger.enqueue(read("page-analysis", documentId, 6, { outcome: "failed" })); };

const READERS: Array<[string, Reads[]]> = [
  ["no read (text layer)", []],
  ["an OCR read", [ocrRead]],
  ["a vision read", [visionRead]],
  ["a token-heavy vision read", [tokenHeavyRead]],
  ["a Luna table re-read", [lunaReread]],
  ["an OCR read then an escalation", [escalated]],
  ["a table-region read of an OCR page", [tableRegion]],
  ["a failed read", [failedRead]],
  ["every reader, in two activities", [ocrRead, visionRead, tokenHeavyRead, lunaReread, escalated, tableRegion, failedRead]],
];

describe("flat per-option page pricing: one option price per page, whatever read it", () => {
  const PAGES = 6;
  for (const pageClass of ["fast", "ocr", "rich"] as const) {
    for (const [label, reads] of READERS) {
      it(`${pageClass}: ${label} bills ${PAGES} pages at the ${pageClass} price`, async () => {
        const { runId, documentId } = await seedRun(pageClass, PAGES);
        // Two activities (a Temporal re-execution) make the same reads on fresh ledgers.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await activity(runId, documentId, (state, doc) => { for (const r of reads) r(state, doc); });
        }
        await completeDocument(runId, documentId);
        const { credits } = await billed(runId);
        expect(credits).toBeCloseTo(PAGES * TEST_PAGE_CREDITS[pageClass], 9);
      });
    }
  }

  it("Auto: a table-region read charges the OCR price, not Rich; Smartest born-digital pages charge Rich", async () => {
    const auto = await seedRun("ocr", 1);
    await activity(auto.runId, auto.documentId, (state, doc) => {
      state.usageLedger.chargeOcrPage({ documentId: doc, pageNumber: 1, readBy: "page-ocr" });
      state.usageLedger.enqueue(read("page-analysis", doc, 1, { model: "openai/gpt-6-luna" }));
    });
    await completeDocument(auto.runId, auto.documentId);
    expect((await billed(auto.runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.ocr, 9);

    const smartest = await seedRun("rich", 3);
    await completeDocument(smartest.runId, smartest.documentId); // no read at all: every page from the text layer
    expect((await billed(smartest.runId)).credits).toBeCloseTo(3 * TEST_PAGE_CREDITS.rich, 9);
  });

  it("token-heavy pages add no Rich units under option pricing; a per-read run still adds them", async () => {
    const option = await seedRun("rich", 1);
    await activity(option.runId, option.documentId, (state, doc) => { state.usageLedger.enqueue(read("page-analysis", doc, 1, { outputTokens: 12_000 })); });
    await completeDocument(option.runId, option.documentId);
    expect((await billed(option.runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);

    const perRead = await seedRun(null, 1);
    await activity(perRead.runId, perRead.documentId, (state, doc) => { state.usageLedger.enqueue(read("page-analysis", doc, 1, { outputTokens: 12_000 })); });
    await completeDocument(perRead.runId, perRead.documentId);
    expect((await billed(perRead.runId)).credits).toBeGreaterThan(TEST_PAGE_CREDITS.rich * 10);
  });

  it("the run-wide completion charge (runs before the per-document rule) prices remaining pages at the option class", async () => {
    const { runId, documentId } = await seedRun("ocr", 4, { perDocument: false });
    await activity(runId, documentId, visionRead);
    await withStore(async (store) => {
      for (let i = 0; i < 2; i += 1) await recordPageBaseFee(sqlOf(store), await loadRunState(store, runId));
    });
    expect((await billed(runId)).credits).toBeCloseTo(4 * TEST_PAGE_CREDITS.ocr, 9);
  });

  it("speed boost multiplies the option price once, read or not", async () => {
    const { runId, documentId } = await seedRun("ocr", 4, { pipeline: { speedBoost: true } });
    await activity(runId, documentId, escalated);
    await completeDocument(runId, documentId);
    expect((await billed(runId)).credits).toBeCloseTo(4 * TEST_PAGE_CREDITS.ocr * 4, 9);
  });

  it("charges only the run's own organization, and another organization's run is never charged or debited", async () => {
    const mine = await seedRun("rich", 2, { org: "o1" });
    const theirs = await seedRun("rich", 2, { org: "o2" });
    const before = await db.query<{ n: string }>(`select count(*)::text as n from usage_events where org_id = 'o2'`);
    // o1's ledger records a read naming o2's document (a hostile or confused reference): it charges o1's run, never o2.
    await activity(mine.runId, mine.documentId, (state, doc) => {
      state.usageLedger.enqueue(read("page-analysis", doc, 1));
      state.usageLedger.enqueue(read("page-analysis", theirs.documentId, 1));
    });
    await completeDocument(mine.runId, mine.documentId);
    // o1's completion statement scoped to o2's document charges nothing: the document is not in o1's run and org.
    await withStore(async (store) => {
      const state = await loadRunState(store, mine.runId);
      const statement = chargeDocumentsFastStatement(sqlOf(store), state, { documentId: theirs.documentId }, { accrue: false });
      if (statement) await statement;
    });
    const charged = await billed(mine.runId);
    expect(charged.orgs).toEqual(["o1"]);
    const after = await db.query<{ n: string }>(`select count(*)::text as n from usage_events where org_id = 'o2'`);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
    const theirsBilled = await billed(theirs.runId);
    expect(theirsBilled.credits).toBe(0);
  });
});

describe("option class pin and helpers", () => {
  function ledger(values: Record<string, string> = {}) {
    return { values, read: (key: string) => values[key], record: (key: string, value: string) => { values[key] = value; } };
  }
  const run = (pipeline: Record<string, unknown>, stats: Record<string, unknown> = {}) => ({ pipeline: pipeline as never, stats });

  it("maps each option to its class: Text fast, Auto ocr, Smartest and visual indexing rich", () => {
    expect(optionPageClass({ ...pipelineFieldsForQuality("fastest", { readScans: false }) } as never)).toBe("fast");
    expect(optionPageClass({ ...pipelineFieldsForQuality("auto") } as never)).toBe("ocr");
    expect(optionPageClass({ ...pipelineFieldsForQuality("smartest") } as never)).toBe("rich");
    // Visual indexing is live only with DOCSLURP_DEFERRED_PROFILES=1; with the flag off a stored "visual" runs as full.
    expect(optionPageClass({ ...pipelineFieldsForQuality("auto"), indexingMode: "visual" } as never)).toBe("ocr");
    vi.stubEnv("DOCSLURP_DEFERRED_PROFILES", "1");
    try {
      expect(optionPageClass({ ...pipelineFieldsForQuality("auto"), indexingMode: "visual" } as never)).toBe("rich");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("pins a first start when the operator has it on and the fleet advertises it; keeps the pin; earlier runs stay per-read", async () => {
    const fresh = ledger();
    expect(await pinRunOptionPageClass({ artifactLedger: fresh, run: run(pipelineFieldsForQuality("auto")) }, async () => true, { completedDocuments: false })).toBe("ocr");
    expect(fresh.values[OPTION_PAGE_CLASS_SLOT]).toBe("ocr");
    expect(await pinRunOptionPageClass({ artifactLedger: fresh, run: run(pipelineFieldsForQuality("smartest")) }, async () => false, { completedDocuments: false })).toBe("ocr");

    for (const [values, stats, completedDocuments] of [
      [{ [PAGE_BILLING_RULES_SLOT]: "v" }, {}, false],
      [{ [OCR_PAGE_CLASS_SLOT]: "1" }, {}, false],
      [{}, { pageCharges: {} }, false],
      [{}, {}, true],
    ] as const) {
      const earlier = ledger({ ...values });
      expect(await pinRunOptionPageClass({ artifactLedger: earlier, run: run(pipelineFieldsForQuality("auto"), stats) }, async () => true, { completedDocuments })).toBeNull();
      expect(earlier.values[OPTION_PAGE_CLASS_SLOT]).toBe("0");
    }
    for (const fleet of [async () => false, async () => { throw new Error("registry down"); }]) {
      const notReady = ledger();
      expect(await pinRunOptionPageClass({ artifactLedger: notReady, run: run({}) }, fleet, { completedDocuments: false })).toBeNull();
    }
    const fleet = vi.fn(async () => true);
    expect(await pinRunOptionPageClass({ artifactLedger: ledger(), run: run({}) }, fleet, { completedDocuments: false, env: { DOCSLURP_OPTION_PAGE_PRICING: "off" } })).toBeNull();
    expect(fleet).not.toHaveBeenCalled();
    expect(optionPagePricingConfigured({})).toBe(true);
    expect(optionPagePricingConfigured({ DOCSLURP_OPTION_PAGE_PRICING: "false" })).toBe(false);
  });

  it("reads the pin; an unknown value prices per read, never below the reader", () => {
    expect(runOptionPageClass(ledger({ [OPTION_PAGE_CLASS_SLOT]: "rich" }))).toBe("rich");
    expect(runOptionPageClass(ledger({ [OPTION_PAGE_CLASS_SLOT]: "0" }))).toBeNull();
    expect(runOptionPageClass(ledger())).toBeNull();
    expect(runOptionPageClass(ledger({ [OPTION_PAGE_CLASS_SLOT]: "free" }))).toBeNull();
  });

  it("advertises the capability only with the settlement and per-document schema", async () => {
    const base = { creditLeasesActive: async () => false, lexicalColumnPresent: async () => false };
    expect(await resolveWorkerCapabilities({ ...base, ocrPageClassSettlement: async () => true, fastPerDocumentSchema: async () => true })).toContain("billing.option-page-class");
    expect(await resolveWorkerCapabilities({ ...base, ocrPageClassSettlement: async () => true, fastPerDocumentSchema: async () => false })).not.toContain("billing.option-page-class");
  });

  it("measured pages owe the option price in spend checks", () => {
    expect(runMeasuredPagesCredits({ fastPages: 2, ocrFrames: 1 }, false, "rich")).toBeCloseTo(3 * TEST_PAGE_CREDITS.rich, 9);
    expect(runMeasuredPagesCredits({ fastPages: 2, ocrFrames: 1 })).toBeCloseTo(2 * TEST_PAGE_CREDITS.fast + TEST_PAGE_CREDITS.ocr, 9);
  });
});

describe("margin gate input under option pricing", () => {
  it("values every option's page reads at its class, Auto's table and region reads included; per-read runs keep the earlier value", () => {
    expect(marginPageClass("fast")).toBe("fast");
    expect(marginPageClass("rich")).toBe("rich");
    expect(marginPageClass("ocr")).toBe("ocr");
    expect(marginPageClass(null)).toBeNull();
    const seen: Array<Parameters<NonNullable<PricingProvider["automaticCallValueUsd"]>>[0]> = [];
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: (call) => { seen.push(call); return 1; } });
    automaticCallValue("page-transcription", "vision/a", { inputTokens: 1, outputTokens: 1 }, "pick", { pageClass: "rich" });
    automaticCallValue("page-transcription", "vision/a", { inputTokens: 1, outputTokens: 1 }, "pick", { pageClass: null });
    automaticCallValue("chart-read", "vision/a", { inputTokens: 1, outputTokens: 1 }, "pick", { pageClass: "rich" });
    expect(seen.map((call) => call.pageClass)).toEqual(["rich", undefined, undefined]);
  });
});

describe("option pricing: database backstop and uncharged-read budget", () => {
  /** A page charge as a worker from before option pricing writes it: priced by its reader, no metadata.optionClass. */
  const oldCharge = (id: string, runId: string, documentId: string, metric: string, cost: number) => db.query(
    `insert into usage_events (id, user_id, run_id, org_id, project_id, provider, model, metric, amount, unit, cost_cents, metadata)
     values ($1, 'u1', $2, 'o1', 'w', 'docslurp', 'price-card', $3, 1, 'page', $4, $5)`,
    [id, runId, metric, cost, JSON.stringify({ billable: true, unitCharge: true, documentId, pageNumber: 1, pageRules: 3, perDocument: true })]);

  it("refuses an older worker's page charges on a pinned run; an unpinned run and the rollback switch accept them", async () => {
    const pinned = await seedRun("rich", 2);
    for (const [prefix, metric] of [["ocr", "ingest-page-ocr"], ["rich", "ingest-page-rich"], ["fast", "ingest-page-fast"]] as const) {
      await expect(oldCharge(`${prefix}:${pinned.runId}:${pinned.documentId}:1`, pinned.runId, pinned.documentId, metric, 0.01))
        .rejects.toMatchObject({ code: "DS001", message: expect.stringMatching(/option class/) });
    }
    expect((await billed(pinned.runId)).credits).toBe(0);
    // A current worker's charges on the same run are accepted.
    await activity(pinned.runId, pinned.documentId, ocrRead);
    expect((await billed(pinned.runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);

    const perRead = await seedRun(null, 2);
    await expect(oldCharge(`ocr:${perRead.runId}:${perRead.documentId}:1`, perRead.runId, perRead.documentId, "ingest-page-ocr", 0.01)).resolves.toBeDefined();

    const other = await seedRun("ocr", 2);
    await db.exec(`set docslurp.page_rules_guard = 'off'`);
    try {
      await expect(oldCharge(`ocr:${other.runId}:${other.documentId}:1`, other.runId, other.documentId, "ingest-page-ocr", 0.01)).resolves.toBeDefined();
    } finally {
      await db.exec(`reset docslurp.page_rules_guard`);
    }
  });

  it("a model read that settles to 0 credits stays in the org's uncharged-read budget; a charged read leaves it", async () => {
    const { runId, documentId } = await seedRun("ocr", 2);
    const ticket = `ticket-${runId}`;
    const firstTicket = `ticket-first-${runId}`;
    await db.query(`insert into vision_org_attempts (id, org_id, weight_cents) values ($1, 'o1', 1), ($2, 'o1', 1)`, [ticket, firstTicket]);
    const withTicket = (events: UsageEvent[], value: string) => events.map((event) => (event.metric === "ingest-page-rich" ? { ...event, visionAttemptTicket: value } : event));
    // Page 2: an OCR read, then a model re-read of the page (an Auto table-region read). The re-read adds 0.
    await activity(runId, documentId, (state, doc) => state.usageLedger.chargeOcrPage({ documentId: doc, pageNumber: 2, readBy: "page-ocr" }));
    await withStore(async (store) => {
      const state = await loadRunState(store, runId);
      state.usageLedger.enqueue(read("page-analysis", documentId, 2));
      const batch = state.usageLedger.checkpoint();
      await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: withTicket(batch.events, ticket) });
      batch.commit();
    });
    // Page 1: a first model read charges the Auto price and releases its request.
    await withStore(async (store) => {
      const state = await loadRunState(store, runId);
      state.usageLedger.enqueue(read("page-analysis", documentId, 1));
      const batch = state.usageLedger.checkpoint();
      await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: withTicket(batch.events, firstTicket) });
      batch.commit();
    });
    const { rows } = await db.query<{ id: string }>(`select id from vision_org_attempts where id = any($1::text[])`, [[ticket, firstTicket]]);
    expect(rows.map((row) => row.id)).toEqual([ticket]);
    expect((await billed(runId)).credits).toBeCloseTo(2 * TEST_PAGE_CREDITS.ocr, 9);
  });
});

describe("a page read after its document's completion charge paid it (migration 20261206T0200)", () => {
  type Row = { id: string; cost: number; metadata: Record<string, unknown> };
  const rows = async (runId: string): Promise<Row[]> => (await db.query<{ id: string; cost: string; metadata: Record<string, unknown> }>(
    `select id, cost_cents::text as cost, metadata from usage_events where run_id = $1 and metric = any($2::text[]) order by id`,
    [runId, [...PAGE_CHARGE_METRICS]])).rows.map((row) => ({ id: row.id, cost: Number(row.cost), metadata: row.metadata }));
  const visionAt = (pageNumber: number, model?: string): Reads => (state, documentId) => {
    state.usageLedger.enqueue(read("page-analysis", documentId, pageNumber, model ? { model } : {}));
  };
  const ocrAt = (pageNumber: number): Reads => (state, documentId) => state.usageLedger.chargeOcrPage({ documentId, pageNumber, readBy: "page-ocr" });
  /** Two activities (a Temporal re-execution), each persisting twice: a retried read inserts nothing twice. */
  const twice = async (runId: string, documentId: string, reads: Reads) => {
    for (let attempt = 0; attempt < 2; attempt += 1) await activity(runId, documentId, reads);
  };

  for (const pageClass of ["ocr", "rich"] as const) {
    it(`${pageClass}: the document completes, then a vision read of its page: one page at the class`, async () => {
      const { runId, documentId } = await seedRun(pageClass, 1);
      await completeDocument(runId, documentId);
      await twice(runId, documentId, visionAt(1));
      expect((await billed(runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS[pageClass], 9);
      const read = (await rows(runId)).find((row) => row.id.startsWith("rich:"))!;
      expect(read.cost).toBe(0);
      expect(read.metadata).toMatchObject({ upgradeFrom: "fast", paidBy: `fast:${runId}:${documentId}` });
      expect(read.metadata).not.toHaveProperty("upgradeOf");
      expect(Number(read.metadata.paidByCents)).toBeCloseTo(TEST_PAGE_CREDITS[pageClass], 9);
    });

    it(`${pageClass}: the document completes, then an OCR read and an escalation of its page: one page at the class`, async () => {
      const { runId, documentId } = await seedRun(pageClass, 1);
      await completeDocument(runId, documentId);
      await twice(runId, documentId, ocrAt(1));
      await twice(runId, documentId, (state, doc) => { state.usageLedger.enqueue(read("ocr-escalation", doc, 1)); });
      expect((await billed(runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS[pageClass], 9);
      const byId = Object.fromEntries((await rows(runId)).map((row) => [row.id.split(":")[0], row]));
      expect(byId.ocr).toMatchObject({ cost: 0, metadata: { upgradeFrom: "fast", paidBy: `fast:${runId}:${documentId}` } });
      expect(byId.rich).toMatchObject({ cost: 0, metadata: { upgradeOf: `ocr:${runId}:${documentId}:1`, upgradeFrom: "ocr", paidBy: `fast:${runId}:${documentId}` } });
    });
  }

  it("a read before completion is unchanged: charged at the class, and the completion charge leaves the page out", async () => {
    const { runId, documentId } = await seedRun("rich", 2);
    await twice(runId, documentId, visionAt(1));
    await completeDocument(runId, documentId);
    const all = await rows(runId);
    expect(all.find((row) => row.id.startsWith("rich:"))).toMatchObject({ cost: TEST_PAGE_CREDITS.rich });
    expect(all.find((row) => row.id.startsWith("rich:"))!.metadata).not.toHaveProperty("paidBy");
    expect(all.find((row) => row.id.startsWith("fast:"))!.metadata).toMatchObject({ pages: 1 });
    expect((await billed(runId)).credits).toBeCloseTo(2 * TEST_PAGE_CREDITS.rich, 9);
  });

  it("a multi-page document where only some pages are read later bills each page once", async () => {
    const { runId, documentId } = await seedRun("rich", 5);
    await twice(runId, documentId, visionAt(1)); // read before completion
    await completeDocument(runId, documentId); // pages 2..5 at the class
    await twice(runId, documentId, (state, doc) => { visionAt(2)(state, doc); visionAt(4)(state, doc); });
    await twice(runId, documentId, visionAt(4, "openai/gpt-6-luna")); // a second reader of a page: nothing more
    expect((await billed(runId)).credits).toBeCloseTo(5 * TEST_PAGE_CREDITS.rich, 9);
    const paid = (await rows(runId)).filter((row) => row.metadata.paidBy).map((row) => row.id);
    expect(paid).toEqual([`rich:${runId}:${documentId}:2`, `rich:${runId}:${documentId}:4`]);
  });

  it("a read of a page outside the counted pages is charged in full", async () => {
    const { runId, documentId } = await seedRun("rich", 2);
    await completeDocument(runId, documentId);
    await twice(runId, documentId, visionAt(3));
    expect((await billed(runId)).credits).toBeCloseTo(3 * TEST_PAGE_CREDITS.rich, 9);
    expect((await rows(runId)).find((row) => row.id.startsWith("rich:"))!.metadata).not.toHaveProperty("paidBy");
  });

  it("a per-read (unpinned) run is unchanged: the later read is charged at its reader's price", async () => {
    const { runId, documentId } = await seedRun(null, 1);
    await completeDocument(runId, documentId);
    await twice(runId, documentId, visionAt(1));
    expect((await billed(runId)).byMetric).toEqual({ "ingest-page-fast": TEST_PAGE_CREDITS.fast, "ingest-page-rich": TEST_PAGE_CREDITS.rich });
    const read = (await rows(runId)).find((row) => row.id.startsWith("rich:"))!;
    expect(read.metadata).not.toHaveProperty("paidBy");
    expect(read.metadata).not.toHaveProperty("upgradeOf");
  });

  it("a completion charge of another run or organization never pays a read", async () => {
    const mine = await seedRun("rich", 1, { org: "o1" });
    const theirs = await seedRun("rich", 1, { org: "o2" });
    await completeDocument(theirs.runId, theirs.documentId);
    // o1's run records a read naming o2's document: no completion charge of o1's run paid it.
    await activity(mine.runId, mine.documentId, visionAt(1));
    await activity(mine.runId, theirs.documentId, visionAt(1));
    const paid = (await rows(mine.runId)).filter((row) => row.metadata.paidBy);
    expect(paid).toEqual([]);
    expect((await billed(theirs.runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);
  });

  it("drops paidBy a writer supplies: only the trigger marks a read paid", async () => {
    const { runId, documentId } = await seedRun("rich", 1);
    await db.query(
      `insert into usage_events (id, user_id, run_id, org_id, project_id, provider, model, metric, amount, unit, cost_cents, metadata)
       values ($1, 'u1', $2, 'o1', 'w', 'docslurp', 'price-card', 'ingest-page-rich', 1, 'page', $3, $4)`,
      [`rich:${runId}:${documentId}:1`, runId, TEST_PAGE_CREDITS.rich, JSON.stringify({ billable: true, unitCharge: true, documentId, pageNumber: 1,
        optionClass: "rich", upgradeFrom: "fast", paidBy: "fast:forged", paidByCents: 1 })]);
    const read = (await rows(runId))[0]!;
    expect(read.cost).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);
    expect(read.metadata).not.toHaveProperty("paidBy");
    expect(read.metadata).not.toHaveProperty("paidByCents");
  });

  it("budget: a first read the completion charge paid releases its request; a later escalation of the page stays uncharged", async () => {
    const { runId, documentId } = await seedRun("rich", 2);
    const [first, escalation, retried] = ["first", "escalation", "retried"].map((name) => `ticket-${name}-${runId}`);
    await db.query(`insert into vision_org_attempts (id, org_id, weight_cents) values ($1, 'o1', 1), ($2, 'o1', 1), ($3, 'o1', 1)`, [first, escalation, retried]);
    const withTicket = (events: UsageEvent[], value: string) => events.map((event) => (event.metric.startsWith("ingest-page-") ? { ...event, visionAttemptTicket: value } : event));
    const persist = async (reads: Reads, ticket: string) => withStore(async (store) => {
      const state = await loadRunState(store, runId);
      reads(state, documentId);
      const batch = state.usageLedger.checkpoint();
      await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: withTicket(batch.events, ticket) });
      batch.commit();
    });
    await completeDocument(runId, documentId);
    // Page 1: the page's first read after completion settles to 0 and releases like a charged read.
    await persist(visionAt(1), first);
    // Page 2: an OCR read after completion (paid by it), then an escalation of the same page: a second read, kept counted.
    await activity(runId, documentId, ocrAt(2));
    await persist((state, doc) => { state.usageLedger.enqueue(read("ocr-escalation", doc, 2)); }, escalation);
    // The pipelined statement path (runUsageEventStatements) releases alike: a retried first read inserts nothing new.
    await withStore(async (store) => {
      const state = await loadRunState(store, runId);
      visionAt(1)(state, documentId);
      const batch = state.usageLedger.checkpoint();
      const usage = runUsageEventStatements({ client: sqlOf(store), state, usageEvents: withTicket(batch.events, retried) });
      await Promise.all(usage.statements.map((statement) => statement.execute()));
    });
    const { rows: left } = await db.query<{ id: string }>(`select id from vision_org_attempts where id = any($1::text[]) order by id`, [[first, escalation, retried]]);
    expect(left.map((row) => row.id).sort()).toEqual([escalation, retried].sort());
    expect((await billed(runId)).credits).toBeCloseTo(2 * TEST_PAGE_CREDITS.rich, 9);
  });

  it("the pipelined statement path releases a first read the completion charge paid", async () => {
    const { runId, documentId } = await seedRun("rich", 1);
    const ticket = `ticket-pipelined-${runId}`;
    await db.query(`insert into vision_org_attempts (id, org_id, weight_cents) values ($1, 'o1', 1)`, [ticket]);
    await completeDocument(runId, documentId);
    await withStore(async (store) => {
      const state = await loadRunState(store, runId);
      visionAt(1)(state, documentId);
      const batch = state.usageLedger.checkpoint();
      const events = batch.events.map((event) => (event.metric === "ingest-page-rich" ? { ...event, visionAttemptTicket: ticket } : event));
      const usage = runUsageEventStatements({ client: sqlOf(store), state, usageEvents: events });
      await Promise.all(usage.statements.map((statement) => statement.execute()));
    });
    const { rows: left } = await db.query(`select id from vision_org_attempts where id = $1`, [ticket]);
    expect(left).toEqual([]);
    expect((await billed(runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);
  });

  it("a dearer read than the completion charge's price per page owes the difference (reprocess share, speed boost)", async () => {
    // A completion charge at half the class per page (a reprocess run's completion share): the later read owes the rest.
    const { runId, documentId } = await seedRun("rich", 2);
    await db.query(
      `insert into usage_events (id, user_id, run_id, org_id, project_id, provider, model, metric, amount, unit, cost_cents, metadata)
       values ($1, 'u1', $2, 'o1', 'w', 'docslurp', 'price-card', 'ingest-page-fast', 2, 'page', $3, $4)`,
      [`fast:${runId}:${documentId}`, runId, TEST_PAGE_CREDITS.rich, JSON.stringify({ billable: true, unitCharge: true, documentId, pages: 2,
        perDocument: true, pageRules: 3, optionClass: "rich", multiplier: 0.5 })]);
    await twice(runId, documentId, visionAt(1));
    expect((await billed(runId)).credits).toBeCloseTo(1.5 * TEST_PAGE_CREDITS.rich, 9);
    expect((await rows(runId)).find((row) => row.id.startsWith("rich:"))!.cost).toBeCloseTo(TEST_PAGE_CREDITS.rich / 2, 9);

    // Speed boost multiplies both the completion charge and the read: the read still owes 0.
    const boosted = await seedRun("rich", 2, { pipeline: { speedBoost: true } });
    await completeDocument(boosted.runId, boosted.documentId);
    await twice(boosted.runId, boosted.documentId, visionAt(2));
    const { credits } = await billed(boosted.runId);
    const fastCost = (await rows(boosted.runId)).find((row) => row.id.startsWith("fast:"))!.cost;
    expect(credits).toBeCloseTo(fastCost, 9);
    expect((await rows(boosted.runId)).find((row) => row.id.startsWith("rich:"))!.cost).toBe(0);
  });

  it("one completion charge pays at most as many later reads as it charged pages", async () => {
    // billing_pages below page_count: the completion charge counted 2 pages, the text splits into 4.
    const { runId, documentId } = await seedRun("rich", 4);
    await db.query(`update documents set billing_pages = 2 where id = $1`, [documentId]);
    await completeDocument(runId, documentId);
    await twice(runId, documentId, (state, doc) => { for (const page of [1, 2, 3, 4]) visionAt(page)(state, doc); });
    expect((await rows(runId)).filter((row) => row.metadata.paidBy).length).toBe(2);
    expect((await billed(runId)).credits).toBeCloseTo(4 * TEST_PAGE_CREDITS.rich, 9);
  });

  it("an OCR read of a page a completion-paid model read already charged inserts nothing and releases its request", async () => {
    const { runId, documentId } = await seedRun("rich", 1);
    const ticket = `ticket-covered-${runId}`;
    await db.query(`insert into vision_org_attempts (id, org_id, weight_cents) values ($1, 'o1', 1)`, [ticket]);
    await completeDocument(runId, documentId);
    await twice(runId, documentId, visionAt(1));
    await withStore(async (store) => {
      const state = await loadRunState(store, runId);
      ocrAt(1)(state, documentId);
      const batch = state.usageLedger.checkpoint();
      const events = batch.events.map((event) => (event.metric === "ingest-page-ocr" ? { ...event, visionAttemptTicket: ticket } : event));
      await persistRunUsageEvents({ client: sqlOf(store), state, usageEvents: events });
    });
    expect((await rows(runId)).map((row) => row.id.split(":")[0])).toEqual(["fast", "rich"]);
    expect((await db.query(`select id from vision_org_attempts where id = $1`, [ticket])).rows).toEqual([]);
    expect((await billed(runId)).credits).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);
  });

  it("a non-unit OCR row naming a completion charge earns a later model read no credit", async () => {
    const { runId, documentId } = await seedRun("rich", 1);
    await db.query(
      `insert into usage_events (id, user_id, run_id, org_id, project_id, provider, model, metric, amount, unit, cost_cents, metadata)
       values ($1, 'u1', $2, 'o1', 'w', 'docslurp', 'price-card', 'ingest-page-ocr', 1, 'page', 0, $3)`,
      [`ocr:${runId}:${documentId}:1`, runId, JSON.stringify({ documentId, pageNumber: 1, optionClass: "rich",
        paidBy: `fast:${runId}:${documentId}`, paidByCents: 1e9 })]);
    await twice(runId, documentId, visionAt(1));
    const read = (await rows(runId)).find((row) => row.id.startsWith("rich:"))!;
    expect(read.cost).toBeCloseTo(TEST_PAGE_CREDITS.rich, 9);
    expect(read.metadata).not.toHaveProperty("paidBy");
  });
});
