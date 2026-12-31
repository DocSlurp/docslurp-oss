import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const guest = vi.hoisted(() => ({ hostCalls: 0 }));
vi.mock("./vision-tables-guest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vision-tables-guest.js")>();
  return {
    ...actual,
    // The host must never run the guest parser in the service profile.
    readVisionTablesBatch: vi.fn(() => { guest.hostCalls += 1; throw new Error("host HTML parser invoked"); }),
    __actual: actual,
  };
});

import * as guestModule from "./vision-tables-guest.js";
import { formatStructureRepairs, neutralizeReservedMarkers, normalizedNativeTables, readVisionRegionTable, regionTableParts, renderVisionTablePages, sanitizeVisionPageTables, type VisionTableStats } from "./vision-tables-vm.js";
import { pageHoldsTable } from "../lib/table-region.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";
import { reconstructRasterTable } from "../routing/raster-table.js";
import type { ExecutorDeps } from "../routing/executors/types.js";

const actual = (guestModule as unknown as { __actual: typeof import("./vision-tables-guest.js") }).__actual;

/** A stand-in for the parser VM: runs the real guest on the job file, as the VM's node does. */
function vmRunner(transform?: (result: unknown[]) => unknown) {
  return {
    run: vi.fn(async (plan: { binary: string; args: string[] }) => {
      expect(plan.binary).toBe("node");
      expect(plan.args[GUEST_NODE_FLAGS.length + 0]).toMatch(/vision-tables\.mjs$/);
      const pages = JSON.parse(await readFile(plan.args[GUEST_NODE_FLAGS.length + 1]!, "utf8"));
      const result = actual.readVisionTablesBatch(pages, plan.args.at(-1) === "--strict-region");
      await writeFile(plan.args[GUEST_NODE_FLAGS.length + 2]!, JSON.stringify(transform ? transform(result) : result));
      return { stdout: "", stderr: "" };
    }),
  };
}

afterEach(() => { vi.unstubAllEnvs(); guest.hostCalls = 0; });

describe("raster table reconstruction from seeded bounds", () => {
  const region = { pageNumber: 2, bbox: { x: 32, y: 141, width: 360, height: 175 } };
  const raster = { path: "page-2.png", mimeType: "image/png", pageNumber: 2 };
  const crop = { path: "page-2-crop.png", mimeType: "image/png" };
  const table = [
    "<table><thead>",
    '<tr><th rowspan="2">Station</th><th colspan="2">Readings</th></tr>',
    "<tr><th>Morning</th><th>Evening</th></tr>",
    "</thead><tbody>",
    "<tr><th>North &amp; West</th><td>7.2</td><td></td></tr>",
    '<tr><td rowspan="2" colspan="3">No further readings</td></tr><tr></tr>',
    "</tbody></table>",
  ].join("");

  function reader(text: string) {
    const withRaster: ExecutorDeps["withRaster"] = async (pageNumber, fn) => {
      expect(pageNumber).toBe(region.pageNumber);
      return fn(raster);
    };
    const withCrop: ExecutorDeps["withCrop"] = async (pageRaster, bbox, fn) => {
      expect(pageRaster).toBe(raster);
      expect(bbox).toEqual(region.bbox);
      return fn(crop);
    };
    return { withRaster, withCrop, runner: vmRunner(), readCrop: vi.fn(async () => text) };
  }

  it("reads only the crop and preserves every cell, section, span and blank", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const deps = reader(table);
    const result = await reconstructRasterTable(region, deps);
    expect(deps.readCrop).toHaveBeenCalledExactlyOnceWith({
      crop, pageNumber: 2, prompt: expect.stringContaining("rowspan and colspan"), signal: undefined,
    });
    expect(deps.runner.run).toHaveBeenCalledTimes(1);
    expect(deps.runner.run).toHaveBeenCalledWith(expect.objectContaining({ maxOutputBytes: 512 * 1024 }), undefined);
    const cell = (t: string, h: boolean, rs = 1, cs = 1) => ({ t, h, rs, cs });
    expect(result?.rows).toEqual([
      { head: true, cells: [cell("Station", true, 2), cell("Readings", true, 1, 2)] },
      { head: true, cells: [cell("Morning", true), cell("Evening", true)] },
      { head: false, cells: [cell("North & West", true), cell("7.2", false), cell("", false)] },
      { head: false, cells: [cell("No further readings", false, 2, 3)] },
      { head: false, cells: [] },
    ]);
    expect(result?.markup?.replaceAll("\n", "")).toBe(table);
    expect(guest.hostCalls).toBe(0);
  });

  it.each([
    "",
    "Unrelated prose " + table,
    table + table,
    "<table><tr><td>A</td><td>B</td></tr><tr><td>C</td></tr></table>",
    '<table><tr><td rowspan="2">A</td></tr></table>',
    '<table><tr><td rowspan="0">A</td></tr></table>',
    '<table><tr><td colspan="101">A</td></tr></table>',
    '<table><tbody><tr><td rowspan="2">A</td></tr></tbody><tbody><tr></tr></tbody></table>',
    '<table><tr><td><table><tr><td>A</td></tr></table></td></tr></table>',
    "x".repeat(256 * 1024 + 1),
  ])("refuses output without one complete rectangular table (%#)", async (text) => {
    expect(await reconstructRasterTable(region, reader(text))).toBeNull();
  });

  it("aligns a short continuation only with a unique VM-validated match and next row", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const header = "<tr><th>Order</th><th>Lot</th><th>Instructions</th><th>Status</th></tr>";
    const row = (...cells: string[]) => "<tr>" + cells.map(t => `<td>${t}</td>`).join("") + "</tr>";
    const note = "deliver to MVIDIA dock";
    const next = row("GPU", "A", "hold for review", "");
    const short = "<table><thead>" + header + "</thead><tbody>" + row("", note, "") + next + "</tbody></table>";
    const source = row("", "Lot", note, "Status");
    const labels = row("Order", "", "Instructions", "");
    const read = (body: string, extra: string[] = []) => readVisionRegionTable(short, vmRunner(), undefined, {
      sourceTables: () => ["<table>" + labels + body + "</table>", ...extra],
    });
    const fixed = await read(source + next);
    expect(fixed?.markup).toContain(row("", "", note, ""));
    expect(fixed?.repaired).toBe(true);
    expect(await read(source + source + next)).toBeNull();
    expect(await read(source + next, ["<table>" + labels + source + next + "</table>"])).toBeNull();
    expect(await read(row("", "4500", note, "shipped") + next)).toBeNull();
    const more = row("Jacket", "B", "ready", "");
    const continued = short.replace("</tbody>", more + "</tbody>");
    const sources = ["<table>" + labels + source + next + "</table>", "<table>" + more + "</table>"];
    const repaired = await readVisionRegionTable(continued, vmRunner(), undefined, { sourceTables: () => sources });
    expect(repaired?.markup).toContain(more);
    const failing = vmRunner();
    failing.run.mockImplementationOnce(vmRunner().run).mockRejectedValueOnce(new Error("VM failed"));
    await expect(readVisionRegionTable(short, failing, undefined, { sourceTables: () => sources })).rejects.toThrow("VM failed");
    expect(await read(source + next.replace("GPU", "Jacket"))).toBeNull();
    expect(await read(row("", "", "", note) + next)).toBeNull();
    expect(await read(source.replace(note, "other text") + next)).toBeNull();
    expect(await readVisionRegionTable(short, vmRunner())).toBeNull();
    expect(guest.hostCalls).toBe(0);
  });

  it("rebuilds compact HTML with optional end tags omitted, preserving spans, row headers and blanks", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const compact = table.replace(/<\/t[hdr]>/g, "");
    const runner = vmRunner();
    const result = await readVisionRegionTable(compact, runner);
    expect(result?.markup.replaceAll("\n", "")).toBe(table);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(guest.hostCalls).toBe(0);
  });

  it("with padShortRows, closes short rows with empty cells at their end and keeps every cell", async () => {
    const ragged = '<table><tr><th colspan="2">Spain</th></tr><tr><th rowspan="2">Domain</th><th>Male</th><th>Female</th></tr>' +
      "<tr><td>27.3</td><td>16.8</td></tr><tr><td>Economics</td><td>42.9</td></tr></table>";
    const runner = vmRunner();
    expect(await readVisionRegionTable(ragged, runner)).toBeNull();
    const result = await readVisionRegionTable(ragged, runner, undefined, { padShortRows: true });
    expect(result?.padded).toBe(true);
    expect(result?.markup.replaceAll("\n", "")).toBe(
      '<table><tbody><tr><th colspan="2">Spain</th><th></th></tr><tr><th rowspan="2">Domain</th><th>Male</th><th>Female</th></tr>' +
      "<tr><td>27.3</td><td>16.8</td></tr><tr><td>Economics</td><td>42.9</td><td></td></tr></tbody></table>");
    // A complete rectangle is rendered exactly as without the option.
    expect((await readVisionRegionTable(table, runner, undefined, { padShortRows: true }))?.markup.replaceAll("\n", "")).toBe(table);
    expect(guest.hostCalls).toBe(0);
  });

  describe("header slips a read makes are repaired without padding (shapes refused in production 2026-12-24)", () => {
    const read = async (html: string) => readVisionRegionTable(html, vmRunner());
    const cells = (rows: Array<{ head: boolean; cells: Array<{ t: string; rs: number }> }>) =>
      rows.map((row) => `${row.head ? "h" : "b"}:${row.cells.map((cell) => cell.t + (cell.rs > 1 ? `^${cell.rs}` : "")).join(",")}`);

    it("moves a sub-header row the read put in the body into the header", async () => {
      const result = await read('<table><thead><tr><th rowspan="2">Item</th><th colspan="2">2026</th><th rowspan="2">Total</th></tr></thead>' +
        "<tbody><tr><th>Q1</th><th>Q2</th></tr><tr><td>GPUs</td><td>1</td><td>2</td><td>3</td></tr></tbody></table>");
      expect(result?.repaired).toBe(true);
      expect(cells(result!.rows)).toEqual(["h:Item^2,2026,Total^2", "h:Q1,Q2", "b:GPUs,1,2,3"]);
      expect(result!.markup).toMatch(/<thead>[\s\S]*Q2[\s\S]*<\/thead>/);
    });

    it("gives corner header cells the row span they were one short of", async () => {
      const result = await read("<table><thead><tr><th>Item</th><th>Code</th><th colspan=\"3\">2026</th><th rowspan=\"2\">Total</th>" +
        '<th rowspan="2">Note</th></tr><tr><th>Q1</th><th>Q2</th><th>Q3</th></tr></thead>' +
        "<tbody><tr><td>GPUs</td><td>A</td><td>1</td><td>2</td><td>3</td><td>6</td><td>x</td></tr></tbody></table>");
      expect(cells(result!.rows)).toEqual(["h:Item^2,Code^2,2026,Total^2,Note^2", "h:Q1,Q2,Q3", "b:GPUs,A,1,2,3,6,x"]);
    });

    it("starts a year row that left out its corner with an empty header cell", async () => {
      const result = await read('<table><thead><tr><th colspan="3">Revenue</th></tr><tr><th>2025</th><th>2026</th></tr></thead>' +
        "<tbody><tr><td>GPUs</td><td>1</td><td>2</td></tr><tr><td>Jackets</td><td>3</td><td>4</td></tr></tbody></table>");
      expect(cells(result!.rows)).toEqual(["h:Revenue", "h:,2025,2026", "b:GPUs,1,2", "b:Jackets,3,4"]);
    });

    it("drops empty cells that make a label row wider than the rest", async () => {
      const result = await read("<table><thead><tr><th></th><th>2025</th><th>2026</th></tr></thead><tbody>" +
        "<tr><td>Assets</td><td></td><td></td><td></td></tr><tr><td>Cash</td><td>1</td><td>2</td></tr><tr><td>Debt</td><td>3</td><td>4</td></tr></tbody></table>");
      expect(cells(result!.rows)).toEqual(["h:,2025,2026", "b:Assets,,", "b:Cash,1,2", "b:Debt,3,4"]);
    });

    it.each([
      // The header covers five columns and the body six: which one is missing is unknown.
      '<table><thead><tr><th rowspan="2">Item</th><th colspan="2">A</th><th colspan="2">B</th></tr><tr><th>a1</th><th>a2</th><th>b1</th>' +
        "<th>b2</th></tr></thead><tbody><tr><td>X</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td></tr></tbody></table>",
      // A data row short of a value.
      "<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td><td>5</td></tr></table>",
      // A body row one cell short is never moved, even under a row span or a blank, or as header cells (review of #809).
      "<table><thead><tr><th>Item</th><th>Q1</th><th>Q2</th></tr></thead><tbody><tr><td>GPUs</td><td>1</td><td>2</td></tr>" +
        "<tr><th>Jackets</th><th>5</th><th>6</th></tr><tr><th>7</th><th>8</th></tr></tbody></table>",
      "<table><thead><tr><th>Item</th><th>Q1</th><th>Q2</th></tr></thead><tbody><tr><td></td><td>x</td><td>3</td></tr>" +
        "<tr><th>y</th><th>4</th></tr></tbody></table>",
      "<table><thead><tr><th>Group</th><th>Item</th><th>Qty</th><th>Price</th></tr></thead><tbody>" +
        '<tr><th rowspan="2">GPUs</th><td>A</td><td>1</td><td>10</td></tr><tr><td>B</td><td>2</td><td>20</td></tr>' +
        "<tr><td>Jackets</td><td>3</td><td>30</td></tr></tbody></table>",
      // Header-cell rows after a header that declares no continuation stay in the body.
      "<table><thead><tr><th>Item</th><th>Q1</th><th>Q2</th></tr></thead><tbody><tr><th>GPUs</th><th>1</th><th>2</th></tr>" +
        "<tr><th>7</th><th>8</th></tr><tr><td>X</td><td>1</td><td>2</td></tr></tbody></table>",
      // A year row two cells short: where the missing columns go is unknown.
      "<table><thead><tr><th>2025</th><th>2026</th><th>2027</th></tr></thead><tbody><tr><td>GPUs</td><td>1</td><td>2</td>" +
        "<td>3</td><td>6</td></tr><tr><td>Jackets</td><td>1</td><td>2</td><td>3</td><td>6</td></tr></tbody></table>",
      // Sub-header labels with no column group above them: which columns they head is a guess.
      "<table><thead><tr><th>Item</th><th>Q1</th><th>Q2</th><th>Q3</th></tr><tr><th>a</th><th>b</th></tr></thead>" +
        "<tbody><tr><td>X</td><td>1</td><td>2</td><td>3</td></tr></tbody></table>",
      // Extending a column group would move its own sub-labels under the next group (second review of #809).
      '<table><thead><tr><th colspan="2">A</th><th colspan="2">B</th></tr><tr><th>a1</th><th>a2</th></tr></thead>' +
        "<tbody><tr><td>1</td><td>2</td><td>3</td><td>4</td></tr></tbody></table>",
      '<table><thead><tr><th>Item</th><th colspan="2">A</th><th colspan="2">B</th></tr><tr><th>a1</th><th>a2</th></tr></thead>' +
        "<tbody><tr><td>X</td><td>1</td><td>2</td><td>3</td><td>4</td></tr></tbody></table>",
      // A row span past the table's last row: the read may have left out a row.
      '<table><thead><tr><th>Group</th><th>Qty</th></tr></thead><tbody><tr><td>GPUs</td><td>1</td></tr><tr><th rowspan="2">Jackets</th>' +
        "<td>4</td></tr></tbody></table>",
    ])("leaves an ambiguous table refused (%#)", async (html) => {
      expect(await read(html)).toBeNull();
    });

    it("does not try to repair a table past the repair bound", async () => {
      const wide = "<table>" + '<tr><td colspan="100">1</td></tr>'.repeat(1999) + '<tr><td colspan="99">1</td></tr></table>';
      const started = Date.now();
      expect(await read(wide)).toBeNull();
      expect(Date.now() - started).toBeLessThan(3000);
    });
  });

  describe("structure the rows corroborate is repaired in a region read", () => {
    const body = ["1|9|H100|40|$1", "10|49|H100|36|$4", "50|99|H100|31|$9"]
      .map((row) => `<tr>${row.split("|").map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
    const grouped = '<table><thead><tr><th rowspan="2" colspan="2">Units ordered</th><th colspan="3">Price per unit</th></tr>' +
      `<tr><th>From</th><th>To</th><th>GPU</th><th>Unit</th><th>Freight</th></tr></thead><tbody>${body}</tbody></table>`;

    it.each([false, true])("a group spanning down into its own sublabels is ended at its row, never padded (padShortRows=%s)", async (padShortRows) => {
      const result = await readVisionRegionTable(grouped, vmRunner(), undefined, { padShortRows });
      expect(result?.repaired).toBe(true);
      expect(result?.padded).toBeUndefined();
      expect(result?.markup).toContain('<tr><th colspan="2">Units ordered</th><th colspan="3">Price per unit</th></tr>');
      expect(result?.markup).not.toContain("<td></td>");
      expect(result?.rows.slice(2).map((row) => row.cells.map((cell) => cell.t).join("|"))).toEqual(["1|9|H100|40|$1", "10|49|H100|36|$4", "50|99|H100|31|$9"]);
    });

    it("an uncorroborated header is still refused, or closed with empty cells when asked", async () => {
      const short = grouped.replace("<th>To</th>", "");
      expect(await readVisionRegionTable(short, vmRunner())).toBeNull();
      const padded = await readVisionRegionTable(short, vmRunner(), undefined, { padShortRows: true });
      expect(padded?.padded).toBe(true);
      expect(padded?.markup).toContain('rowspan="2"');
    });

    it("a currency symbol column is joined to its amounts unless the caller compares cells with a text layer", async () => {
      const table = '<table><thead><tr><th>Shipping manifest</th><th colspan="2">Declared</th></tr></thead><tbody>' +
        "<tr><td>Leather jackets (bulk)</td><td>$</td><td>4,395</td></tr><tr><td>H100 pallets</td><td></td><td>4,796</td></tr>" +
        "<tr><td>Total</td><td>$</td><td>9,191</td></tr></tbody></table>";
      const joined = await readVisionRegionTable(table, vmRunner());
      expect(joined?.repaired).toBe(true);
      expect(joined?.markup).toContain("<tr><td>Leather jackets (bulk)</td><td>$4,395</td></tr>");
      expect(joined?.markup).toContain("<tr><th>Shipping manifest</th><th>Declared</th></tr>");
      const kept = await readVisionRegionTable(table, vmRunner(), undefined, { joinSymbolColumns: false });
      expect(kept?.repaired).toBeUndefined();
      expect(kept?.markup).toContain("<td>$</td><td>4,395</td>");
    });

    it("a trailing currency symbol is never joined to the quantity on its right", async () => {
      const order = "<table><thead><tr><th>Artikel</th><th>Preis</th><th></th><th>Menge</th></tr></thead><tbody>" +
        "<tr><td>Lederjacke</td><td>899,00</td><td>€</td><td>3</td></tr><tr><td>GPU</td><td>4.500,00</td><td>€</td><td>12</td></tr></tbody></table>";
      const kept = await readVisionRegionTable(order, vmRunner());
      expect(kept?.repaired).toBeUndefined();
      expect(kept?.markup).toContain("<tr><td>Lederjacke</td><td>899,00</td><td>€</td><td>3</td></tr>");
      expect(kept?.markup).toContain("<tr><td>GPU</td><td>4.500,00</td><td>€</td><td>12</td></tr>");
    });

    // A text-layer region read is compared cell by cell with the page's own table and may replace it: it is kept or
    // refused as read, with only the header slips repaired before this repair existed.
    it.each(["structureRepairs", "joinSymbolColumns"] as const)("a read compared with a text-layer table gets no structure repair (%s: false)", async (option) => {
      const refusals: string[] = [];
      const off = { [option]: false, onRefused: ({ reason }: { reason: string }) => { refusals.push(reason); } };
      // The group that spans down into its own sublabels is refused, as every uneven read of a text-layer table is.
      expect(await readVisionRegionTable(grouped, vmRunner(), undefined, off)).toBeNull();
      expect(refusals).toEqual(["uneven-rows"]);
      // Where short rows are closed with empty cells, the spans stay as read.
      const padded = await readVisionRegionTable(grouped, vmRunner(), undefined, { ...off, padShortRows: true });
      expect(padded?.padded).toBe(true);
      expect(padded?.repaired).toBeUndefined();
      expect(padded?.markup).toContain('<th rowspan="2" colspan="2">Units ordered</th>');
      // A column span one too wide is not narrowed either.
      const wide = '<table><thead><tr><th colspan="2">Fiscal year</th><th>Jackets</th><th>GPUs</th></tr></thead><tbody>' +
        ["FY24", "FY25", "FY26"].map((year) => `<tr><td>${year}</td><td>40</td><td>9</td></tr>`).join("") + "</tbody></table>";
      expect(await readVisionRegionTable(wide, vmRunner(), undefined, off)).toBeNull();
      expect((await readVisionRegionTable(wide, vmRunner()))?.markup).toContain("<tr><th>Fiscal year</th><th>Jackets</th><th>GPUs</th></tr>");
      // The header slips repaired before (a sub-header row read into the body) still are.
      const slipped = '<table><thead><tr><th rowspan="2">GPU</th><th colspan="2">Units</th></tr></thead><tbody>' +
        "<tr><th>FY25</th><th>FY26</th></tr><tr><td>H100</td><td>120</td><td>340</td></tr><tr><td>H200</td><td>60</td><td>410</td></tr></tbody></table>";
      const before = await readVisionRegionTable(slipped, vmRunner());
      const after = await readVisionRegionTable(slipped, vmRunner(), undefined, off);
      expect(after).toEqual(before);
      expect(after?.repaired).toBe(true);
    });
  });

  it("reports why a region table was refused and its shape without its text", async () => {
    const ragged = '<table><thead><tr><th>Item</th><th colspan="2">2026</th></tr></thead>' +
      "<tbody><tr><td>Rent</td><td>$1,200</td></tr><tr><td></td><td>4.5%</td><td>Note</td></tr></tbody></table>";
    const refusals: unknown[] = [];
    expect(await readVisionRegionTable(ragged, vmRunner(), undefined, { onRefused: (refusal) => refusals.push(refusal) })).toBeNull();
    expect(refusals).toEqual([{ reason: "uneven-rows", shape: "w3 h[T,N:2] b[t,n]=2/3 b[_,n,t]" }]);
    refusals.length = 0;
    expect(await readVisionRegionTable("Prose " + table, vmRunner(), undefined, { onRefused: (refusal) => refusals.push(refusal) })).toBeNull();
    expect(refusals).toEqual([{ reason: "not-one-table" }]);
    refusals.length = 0;
    expect(await readVisionRegionTable(table, vmRunner(), undefined, { onRefused: (refusal) => refusals.push(refusal) })).not.toBeNull();
    expect(refusals).toEqual([]);
  });

  it.each([
    "Unrelated prose " + table,
    table + table,
    '<table><tr><td rowspan="2">A</td></tr></table>',
    '<table><tr><td>A</td><td rowspan="2">B</td></tr><tr><td colspan="2">C</td></tr><tr><td>D</td></tr></table>',
    '<table><tbody><tr><td rowspan="2">A</td></tr></tbody><tbody><tr></tr></tbody></table>',
    '<table><tr><td><table><tr><td>A</td></tr></table></td></tr></table>',
    "<table><tbody><tr><td>A</td></tr></tbody><thead><tr><th>B</th><th>C</th></tr></thead></table>",
  ])("with padShortRows, still refuses everything but short rows (%#)", async (text) => {
    expect(await readVisionRegionTable(text, vmRunner(), undefined, { padShortRows: true })).toBeNull();
  });

  it("does not fall back when the parser VM refuses the job", async () => {
    const deps = reader(table);
    deps.runner.run.mockRejectedValueOnce(new Error("parser VM unavailable"));
    await expect(reconstructRasterTable(region, deps)).rejects.toThrow("parser VM unavailable");
    expect(guest.hostCalls).toBe(0);
  });

  it("refuses a region guest response over the byte limit before parsing it", async () => {
    const deps = reader(table);
    deps.runner.run.mockImplementationOnce(async (plan) => {
      await writeFile(plan.args[GUEST_NODE_FLAGS.length + 2]!, "x".repeat(512 * 1024 + 1));
      return { stdout: "", stderr: "" };
    });
    await expect(reconstructRasterTable(region, deps)).rejects.toThrow("vision table result exceeds limit");
    expect(guest.hostCalls).toBe(0);
  });

  it("refuses a table whose escaped markup exceeds the renderer limit", async () => {
    // A quote escapes to six characters: six 16,000-quote cells (under the guest's cell and region limits) render to
    // 576,000 characters, past RENDER_MAX_CHARS (524,288).
    const cell = "<td>" + '"'.repeat(16_000) + "</td>";
    const deps = reader(`<table><tr>${cell.repeat(6)}</tr></table>`);
    expect(await reconstructRasterTable(region, deps)).toBeNull();
    expect(deps.runner.run).toHaveBeenCalledTimes(1);
  });

  it("refuses invalid bounds before obtaining a raster", async () => {
    const deps = { ...reader(table), withRaster: vi.fn() };
    expect(await reconstructRasterTable({ ...region, bbox: { ...region.bbox, x: NaN } }, deps)).toBeNull();
    expect(deps.withRaster).not.toHaveBeenCalled();
  });
});

describe("service profile: model HTML tables are parsed only in the VM", () => {
  it("keeps a fully spanned row in a whole-page transcription", async () => {
    const runner = vmRunner();
    const pages = [
      "Before the schedule.",
      '<table><thead><tr><th colspan="3">Rate schedule</th></tr></thead><tbody>',
      '<tr><td rowspan="2" colspan="2">Standard</td><td rowspan="2">12%</td></tr>',
      "<tr></tr>",
      "<tr><td>Reduced</td><td>Domestic</td><td>8%</td></tr>",
      "</tbody></table>",
      "Notes after the schedule.",
    ].join("\n");
    const { texts, stats } = await sanitizeVisionPageTables([pages], runner, { vmOnly: true });
    expect(texts[0]).toContain('<tr><td rowspan="2" colspan="2">Standard</td><td rowspan="2">12%</td></tr>\n<tr></tr>');
    expect(texts[0]).toContain('<tr><td>Reduced</td><td>Domestic</td><td>8%</td></tr>');
    expect(texts[0]).toContain("Before the schedule.");
    expect(texts[0]).toContain("Notes after the schedule.");
    expect(stats).toMatchObject({ tables: 1, spansDropped: 0, vmCalls: 1 });
    expect(guest.hostCalls).toBe(0);
  });

  it("preserves a covered header row within its own group", async () => {
    const runner = vmRunner();
    const page = '<table><thead><tr><th rowspan="2" colspan="2">Header</th></tr><tr></tr></thead>'
      + '<tbody><tr><td>Item</td><td>Amount</td></tr></tbody></table>';
    const { texts } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    expect(texts[0]?.replaceAll("\n", "")).toBe(page);
  });

  it("clamps a malformed rowspan to its source row group before repairing a table with repeated bodies", async () => {
    const runner = vmRunner();
    const page = '<table><tbody><tr><td rowspan="2">First group</td></tr></tbody>'
      + '<tbody><tr></tr><tr><td>Second group</td></tr></tbody></table>';
    const { texts } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    expect(texts[0]).toBe("<table>\n<tbody>\n<tr><td>First group</td></tr>\n<tr><td>Second group</td></tr>\n</tbody>\n</table>");
  });

  it("retains a valid rowspan within the first of two source body groups", async () => {
    const runner = vmRunner();
    const page = '<table><tbody><tr><td rowspan="2">First group</td><td>First row</td></tr>'
      + '<tr><td>Second row</td></tr></tbody><tbody><tr><td>Next group</td><td>Own column</td></tr></tbody></table>';
    const { texts } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    expect(texts[0]?.replaceAll("\n", "")).toBe(page.replace("</tbody><tbody>", ""));
  });

  it("keeps text in the normal fallback when exact covered-row HTML exceeds the tag cap", async () => {
    const runner = vmRunner();
    // Ten cells a row render as 22 tags: 1,118 rows pass RENDER_MAX_TAGS (24,576) within the guest's row limit.
    const ordinaryRows = Array.from({ length: 1_118 }, (_, index) => `<tr>${`<td>Row ${index}</td>`.repeat(10)}</tr>`).join("");
    const page = `<table><tbody>${ordinaryRows}<tr><td rowspan="2">Last row</td></tr><tr></tr></tbody></table>`;
    const { texts, stats } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    expect(texts[0]).not.toContain("<tr>");
    expect(texts[0]).toContain("| Row 0 |");
    expect(texts[0]).toContain("| Last row |");
    expect(stats).toMatchObject({ tables: 1, gfm: 1 });
  });

  it.each([false, true])("keeps the ordinary table when tentative rows exceed the exact budget (repeated bodies: %s)", async (repeated) => {
    const runner = vmRunner();
    const coveredRows = Array.from({ length: actual.VISION_TABLE_MAX_ROWS / 2 }, () => '<tr><td rowspan="2">Row</td></tr><tr></tr>').join("");
    const nextGroup = repeated ? "</tbody><tbody>" : "";
    const page = `<table><tbody>${coveredRows}${nextGroup}<tr><td>Last row</td></tr></tbody></table>`;
    const { texts, stats } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    // The ordinary table fits the renderer: it stays HTML, every row kept.
    expect(texts[0]).toContain("<td>Last row</td>");
    expect(stats).toMatchObject({ tables: 1, gfm: 0, rawRegions: 0 });
  });

  it.each([
    '<table><tbody><tr><td rowspan="2">First column</td><td>Second column</td></tr><tr></tr><tr><td>A</td><td>B</td></tr></tbody></table>',
    '<table><tbody><tr><td>Ordinary row</td></tr><tr></tr><tr><td>Next row</td></tr></tbody></table>',
  ])("does not infer a covered row without a complete same-group span", async (page) => {
    const runner = vmRunner();
    const { texts } = await sanitizeVisionPageTables([page], runner, { vmOnly: true });
    expect(texts[0]).not.toContain("<tr></tr>");
  });

  it("sends every page of a document to one VM job and renders the typed result", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const runner = vmRunner();
    const pages = Array.from({ length: 40 }, (_, i) => `Page ${i}\n\n<table><tr><th colspan="2">Q${i}</th></tr><tr><td>a</td><td>b</td></tr></table>`);
    const { texts, stats } = await sanitizeVisionPageTables([...pages, "no tables here"], runner, { documentId: "doc" });
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ pages: 40, tables: 40, vmCalls: 1, escapedPages: 0 });
    expect(texts[3]).toBe('Page 3\n\n<table>\n<tbody>\n<tr><th colspan="2">Q3</th></tr>\n<tr><td>a</td><td>b</td></tr>\n</tbody>\n</table>');
    expect(texts[40]).toBe("no tables here");
    expect(guest.hostCalls).toBe(0);
  });

  it("DOCSLURP_SERVICE_PROFILE=service alone also refuses host parsing", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DOCSLURP_SERVICE_PROFILE", "service");
    const { texts } = await sanitizeVisionPageTables(["<table><tr><td>x</td></tr></table>"], null);
    expect(texts[0]).toBe("&lt;table>&lt;tr>&lt;td>x&lt;/td>&lt;/tr>&lt;/table>");
    expect(guest.hostCalls).toBe(0);
  });

  it("fails closed to escaped text when the VM is unavailable or fails; never parses on the host", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const page = "Intro <table><tr><td>Revenue</td></tr></table> and <b>bold</b>";
    const escaped = "Intro &lt;table>&lt;tr>&lt;td>Revenue&lt;/td>&lt;/tr>&lt;/table> and <b>bold</b>";
    expect((await sanitizeVisionPageTables([page], null)).texts[0]).toBe(escaped);
    const failing = { run: vi.fn().mockRejectedValue(new Error("revoked key")) };
    const { texts, stats } = await sanitizeVisionPageTables([page], failing);
    expect(texts[0]).toBe(escaped);
    expect(stats.escapedPages).toBe(1);
    const short = vmRunner((result) => result.slice(1));
    expect((await sanitizeVisionPageTables([page, page], short)).texts).toEqual([escaped, escaped]);
    expect(guest.hostCalls).toBe(0);
  });
});

describe("host validation of the guest's result (a compromised or buggy guest)", () => {
  const page = "a<table><tr><td>x</td></tr></table>b";
  const escaped = "a&lt;table>&lt;tr>&lt;td>x&lt;/td>&lt;/tr>&lt;/table>b";
  const table = (rows: unknown, extra: unknown = []) => ({ k: "table", from: 1, to: 35, rows, extra });
  const forged: Array<[string, unknown]> = [
    ["gap in coverage", [{ k: "keep", from: 0, to: 1 }, { k: "keep", from: 2, to: 36 }]],
    ["overlap", [{ k: "keep", from: 0, to: 2 }, { k: "keep", from: 1, to: 36 }]],
    ["short coverage", [{ k: "keep", from: 0, to: 10 }]],
    ["lt on a non-< character", [{ k: "lt", from: 0, to: 1 }, { k: "keep", from: 1, to: 36 }]],
    ["table not at <table", [{ k: "table", from: 0, to: 35, rows: [], extra: [] }, { k: "keep", from: 35, to: 36 }]],
    ["span out of range", [{ k: "keep", from: 0, to: 1 }, table([{ head: false, cells: [{ h: false, rs: 1, cs: 101, t: "x" }] }]), { k: "keep", from: 35, to: 36 }]],
    ["fractional span", [{ k: "keep", from: 0, to: 1 }, table([{ head: false, cells: [{ h: false, rs: 1.5, cs: 1, t: "x" }] }]), { k: "keep", from: 35, to: 36 }]],
    ["oversized text", [{ k: "keep", from: 0, to: 1 }, table([{ head: false, cells: [{ h: false, rs: 1, cs: 1, t: "x".repeat(20_000) }] }]), { k: "keep", from: 35, to: 36 }]],
    ["unknown kind", [{ k: "html", from: 0, to: 36, html: "<script>" }]],
    ["claims no markup", null],
  ];
  for (const [name, result] of forged) {
    it(`escapes the page on ${name}`, () => {
      expect(renderVisionTablePages([page], [result])).toEqual([escaped]);
    });
  }
  it("guest strings are always escaped by the host, never copied as markup", () => {
    const out = renderVisionTablePages([page], [[
      { k: "keep", from: 0, to: 1 },
      table([{ head: false, cells: [{ h: false, rs: 1, cs: 1, t: '<script>alert(1)</script>"' }] }], ["<img src=x onerror=1>"]),
      { k: "keep", from: 35, to: 36 },
    ]])[0]!;
    expect(out).toBe("a\n\n<table>\n<tbody>\n<tr><td>&lt;script&gt;alert(1)&lt;/script&gt;&quot;</td></tr>\n</tbody>\n</table>\n\n&lt;img src\\=x onerror\\=1&gt;\n\nb");
  });
});

describe("council round 3 (blocking): a shape-valid keep over table markup fails closed", () => {
  it("the reviewer's reproducer: one keep covering a whole table is refused and the page escaped", () => {
    const x = "<table><tr><td>VALUE</td></tr></table>";
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 };
    expect(renderVisionTablePages([x], [[{ k: "keep", from: 0, to: x.length }]], stats)).toEqual(["&lt;table>&lt;tr>&lt;td>VALUE&lt;/td>&lt;/tr>&lt;/table>"]);
    expect(stats.escapedPages).toBe(1);
  });
  const page = "a<table><tr><td>x</td></tr></table>b";
  const escaped = "a&lt;table>&lt;tr>&lt;td>x&lt;/td>&lt;/tr>&lt;/table>b";
  const forged: Array<[string, unknown]> = [
    ["keep around the table", [{ k: "keep", from: 0, to: 36 }]],
    ["keep split inside a tag", [{ k: "keep", from: 0, to: 3 }, { k: "keep", from: 3, to: 36 }]],
    ["stray close tag kept", [{ k: "keep", from: 0, to: 1 }, { k: "table", from: 1, to: 35, rows: [{ head: false, cells: [{ h: false, rs: 1, cs: 1, t: "x" }] }], extra: [] }, { k: "keep", from: 35, to: 36 }].map((s, i) => i === 1 ? { ...s, to: 27 } : i === 2 ? { ...s, from: 27 } : s)],
    ["only the inner rows kept", [{ k: "keep", from: 0, to: 1 }, { k: "lt", from: 1, to: 2 }, { k: "keep", from: 2, to: 36 }]],
  ];
  for (const [name, result] of forged) {
    it(`escapes the page on ${name}`, () => {
      expect(renderVisionTablePages([page], [result])).toEqual([escaped]);
    });
  }
  // Council round 4 M1: no code exemption on the host. Whether text is code depends on the whole stored document, so the
  // guest escapes table tags in code too, and a keep over one (honest-looking or forged) is refused.
  it("table markup inside Markdown code is escaped by the guest, and a keep over it is refused", () => {
    const code = "Example:\n\n```html\n<table><tr><td>x</td></tr></table>\n```\n\nInline `<td>` too.";
    const honest = guestModule.readVisionTables(code) as Array<{ k: string }>;
    expect(honest.filter((s) => s.k === "lt")).toHaveLength(7);
    expect(honest.some((s) => s.k === "table" || s.k === "raw")).toBe(false);
    expect(renderVisionTablePages([code], [honest])).toEqual([
      "Example:\n\n```html\n&lt;table>&lt;tr>&lt;td>x&lt;/td>&lt;/tr>&lt;/table>\n```\n\nInline `&lt;td>` too.",
    ]);
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 };
    expect(renderVisionTablePages([code], [[{ k: "keep", from: 0, to: code.length }]], stats)[0]).not.toMatch(/<t[dr]/);
    expect(stats.escapedPages).toBe(1);
  });
  it.each([false, true])("aligns a group above a complete set of subheadings (padded=%s)", padded => {
    const blanks = padded ? "<th></th><th></th>" : "";
    const row = "<tr><td>1</td><td>9</td><td>10</td><td>20</td>" + (padded ? "<td></td><td></td>" : "") + "</tr>";
    const page = '<table><thead><tr><th rowspan="2" colspan="2">Units</th><th colspan="2">Cost</th>' + blanks +
      "</tr><tr><th>Min</th><th>Max</th><th>GPU</th><th>Board</th></tr></thead><tbody>" + row.repeat(3) + "</tbody></table>";
    const render = (html: string) => renderVisionTablePages([html], [guestModule.readVisionTables(html)])[0]!;
    const fixed = render(page);
    expect(fixed).not.toContain("rowspan");
    expect(fixed).not.toContain("<td></td>");
    expect(fixed.match(/<td>20<\/td>/g)).toHaveLength(3);
    expect(render(fixed)).toBe(fixed);
    expect(render(page.replace("<th>Max</th>", ""))).toContain("rowspan");
    if (padded) expect(render(page.replace("<td></td>", "<td>99</td>"))).toContain("<td>99</td>");
  });

  it("narrows a column span the rows do not corroborate only before any row was closed with empty cells", () => {
    const table = (closing: string) => '<table><thead><tr><th colspan="2">Fiscal year</th><th>Jackets</th><th>GPUs</th></tr></thead><tbody>' +
      ["FY24", "FY25", "FY26"].map((year) => `<tr><td>${year}</td><td>40</td><td>9</td>${closing}</tr>`).join("") + "</tbody></table>";
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 } as VisionTableStats;
    const render = (html: string) => renderVisionTablePages([html], [guestModule.readVisionTables(html)], stats)[0]!;
    const fixed = render(table(""));
    expect(fixed).not.toContain("colspan");
    expect(fixed).not.toContain("<td></td>");
    expect(stats.structureRepairs).toBe(1);
    expect(render(fixed)).toBe(fixed);
    expect(render(table("<td></td>"))).toContain('colspan="2"');
  });

  it("joins a currency symbol column to its amounts and keeps every character", () => {
    const page = '<table><thead><tr><th>Shipping manifest</th><th colspan="2">Declared</th><th colspan="2">Insured</th></tr></thead><tbody>' +
      '<tr><td colspan="5">Quarter ended January 26</td></tr>' +
      "<tr><td>Leather jackets (bulk)</td><td>$</td><td>4,395</td><td>$</td><td>435</td></tr>" +
      "<tr><td>H100 pallets</td><td></td><td>4,796</td><td></td><td>825</td></tr>" +
      "<tr><td>Returned risers</td><td></td><td>(143)</td><td></td><td>—</td></tr>" +
      "<tr><td>Total</td><td>$</td><td>12,017</td><td>$</td><td>2,124</td></tr></tbody></table>";
    const render = (html: string) => renderVisionTablePages([html], [guestModule.readVisionTables(html)])[0]!;
    const fixed = render(page);
    expect(fixed).toContain("<tr><th>Shipping manifest</th><th>Declared</th><th>Insured</th></tr>");
    expect(fixed).toContain('<tr><td colspan="3">Quarter ended January 26</td></tr>');
    expect(fixed).toContain("<tr><td>Leather jackets (bulk)</td><td>$4,395</td><td>$435</td></tr>");
    expect(fixed).toContain("<tr><td>Returned risers</td><td>(143)</td><td>—</td></tr>");
    const text = (html: string) => html.replace(/<[^>]+>|\s+/g, "");
    expect(text(fixed)).toBe(text(page));
    expect(render(fixed)).toBe(fixed);
    // A label of its own over the symbol column keeps the column.
    const labelled = page.replace('<th colspan="2">Declared</th>', "<th>Cur.</th><th>Declared</th>");
    expect(render(labelled)).toContain("<td>$</td><td>4,395</td><td>$435</td>");
  });

  it("renders two tables read side by side as one as the tables they are", () => {
    const page = "Order book\n\n<table><thead><tr><th>GPU orders</th><th>FY25</th><th>FY26</th><th>Jacket orders</th><th>FY25</th><th>FY26</th></tr></thead><tbody>" +
      "<tr><td>H100</td><td>120</td><td>340</td><td>Classic black</td><td>12</td><td>14</td></tr>" +
      "<tr><td>H200</td><td>60</td><td>410</td><td>Cropped</td><td>3</td><td>9</td></tr>" +
      "<tr><td>Total</td><td>180</td><td>750</td><td></td><td></td><td></td></tr>" +
      "<tr><td></td><td></td><td></td><td>Jacket returns</td><td>FY25</td><td>FY26</td></tr>" +
      "<tr><td>Freight</td><td>8</td><td>11</td><td>Classic black</td><td>1</td><td>0</td></tr></tbody></table>\n\nSource: MVIDIA order desk";
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 } as VisionTableStats;
    const render = (html: string) => renderVisionTablePages([html], [guestModule.readVisionTables(html)], stats)[0]!;
    const fixed = render(page);
    expect(fixed.match(/<table>/g)).toHaveLength(3);
    expect(stats.tables).toBe(3);
    expect(fixed.startsWith("Order book\n\n<table>")).toBe(true);
    expect(fixed.endsWith("</table>\n\nSource: MVIDIA order desk")).toBe(true);
    expect(fixed).toContain("<tr><th>Jacket returns</th><th>FY25</th><th>FY26</th></tr>\n</thead>\n<tbody>\n<tr><td>Classic black</td><td>1</td><td>0</td></tr>");
    expect(fixed).toContain("<tr><td>Total</td><td>180</td><td>750</td></tr>\n<tr><td>Freight</td><td>8</td><td>11</td></tr>");
    expect(fixed).not.toContain("<td></td>");
    const cells = (html: string) => [...html.matchAll(/<t[dh]>([^<]+)<\/t[dh]>/g)].map((match) => match[1]!).sort();
    expect(cells(fixed)).toEqual(cells(page));
    expect(render(fixed)).toBe(fixed);
    // Halves that fill the same rows may be one table whose rows relate across it: left as read.
    const even = page.replace(/<tr><td>Total.*<\/tr>(?=<\/tbody>)/, "");
    expect(render(even).match(/<table>/g)).toHaveLength(1);
  });

  it("a region read of side-by-side tables is compared with the page part by part", async () => {
    // Four titled blocks of equal size, two beside two, read as one wide table.
    const block = (title: string, rows: string[][]) => [[title, "Units", "Value"], ...rows];
    const left = [...block("GPU orders", [["H100", "120", "3400"], ["H200", "60", "4100"]]), ...block("GPU returns", [["H100", "7", "210"], ["H200", "2", "95"]])];
    const right = [...block("Jacket orders", [["Classic black", "12", "1440"], ["Cropped", "3", "390"]]), ...block("Jacket returns", [["Suede", "1", "85"], ["Fringed", "4", "520"]])];
    // The right half starts one row lower, so the halves keep rows of their own.
    const lines = [[...left[0]!, ...right[0]!], [...left[1]!, "", "", ""], ...left.slice(2).map((cells, i) => [...cells, ...right[i + 1]!]), ["", "", "", ...right.at(-1)!]];
    const wide = `<table><thead><tr>${lines[0]!.map((cell) => `<th>${cell}</th>`).join("")}</tr></thead><tbody>` +
      lines.slice(1).map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("") + "</tbody></table>";
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 } as VisionTableStats;
    const page = renderVisionTablePages([wide], [guestModule.readVisionTables(wide)], stats)[0]!;
    expect(page.match(/<table>/g)).toHaveLength(4);
    expect(stats.tables).toBe(4);
    // The whole wide read matches no one part well enough: on its own it would be appended as a fifth table.
    expect(pageHoldsTable(page, wide)).toBe(false);
    const region = await readVisionRegionTable(wide, vmRunner());
    const parts = regionTableParts(region!.rows)!;
    expect(parts.map((part) => part.rows[0]!.cells[0]!.t)).toEqual(["GPU orders", "GPU returns", "Jacket orders", "Jacket returns"]);
    expect(parts.every((part) => pageHoldsTable(page, part.markup))).toBe(true);
    expect(page.match(/<table>[\s\S]*?<\/table>/g)).toEqual(parts.map((part) => part.markup));
    // A page holding only some of the parts does not hold the read.
    const partial = page.split("\n\n").slice(0, 2).join("\n\n");
    expect(parts.filter((part) => pageHoldsTable(partial, part.markup))).toHaveLength(2);
    // One table has no parts: it is compared whole, as before.
    const single = await readVisionRegionTable("<table><tr><th>GPU</th><th>Units</th></tr><tr><td>H100</td><td>4</td></tr></table>", vmRunner());
    expect(regionTableParts(single!.rows)).toBeNull();
    expect(regionTableParts(parts[0]!.rows)).toBeNull();
  });

  it("counts structure repairs by kind and logs the counts without cell text", async () => {
    const symbols = '<table><thead><tr><th>Shipping manifest</th><th colspan="2">Declared</th></tr></thead><tbody>' +
      "<tr><td>Leather jackets (bulk)</td><td>$</td><td>4,395</td></tr><tr><td>Total</td><td>$</td><td>9,191</td></tr></tbody></table>";
    const spans = '<table><thead><tr><th colspan="2">Fiscal year</th><th>Jackets</th><th>GPUs</th></tr></thead><tbody>' +
      ["FY24", "FY25", "FY26"].map((year) => `<tr><td>${year}</td><td>40</td><td>9</td></tr>`).join("") + "</tbody></table>";
    const sideBySide = "<table><thead><tr><th>GPU orders</th><th>FY25</th><th>FY26</th><th>Jacket orders</th><th>FY25</th><th>FY26</th></tr></thead><tbody>" +
      "<tr><td>H100</td><td>120</td><td>340</td><td>Classic black</td><td>12</td><td>14</td></tr>" +
      "<tr><td>H200</td><td>60</td><td>410</td><td></td><td></td><td></td></tr><tr><td>Total</td><td>180</td><td>750</td><td></td><td></td><td></td></tr></tbody></table>";
    const plain = "<table><tr><th>GPU</th><th>Units</th></tr><tr><td>H100</td><td>4</td></tr></table>";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { stats } = await sanitizeVisionPageTables([`${symbols}\n\n${symbols}`, `${spans}\n\n${sideBySide}`, plain], vmRunner(), { vmOnly: true, documentId: "doc-1" });
      expect(stats.structureRepairs).toBe(4);
      expect(stats.structureRepairKinds).toEqual({ "symbol-column": 2, "header-span": 1, "side-by-side": 1 });
      // Five tables were read; the side-by-side one is rendered, and counted, as its two parts.
      expect(stats.tables).toBe(6);
      expect(formatStructureRepairs(stats)).toBe("structureRepairs=4 header-span=1 symbol-column=2 side-by-side=1");
      expect(log.mock.calls.map((call) => call.join(" "))).toEqual(["[vision-tables] document=doc-1 structureRepairs=4 header-span=1 symbol-column=2 side-by-side=1"]);
      log.mockClear();
      const untouched = await sanitizeVisionPageTables([plain], vmRunner(), { vmOnly: true, documentId: "doc-2" });
      expect(untouched.stats.structureRepairs).toBeUndefined();
      expect(untouched.stats.structureRepairKinds).toBeUndefined();
      expect(formatStructureRepairs(untouched.stats)).toBe("structureRepairs=0 header-span=0 symbol-column=0 side-by-side=0");
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("trims a raw region and neutralizes markers in linear time", () => {
    // A long run of blanks inside a line, and of newlines inside the text, is rescanned by no pattern.
    const inner = `a${" ".repeat(60_000)}b${"\n".repeat(60_000)}c \t`;
    const page = `<table>  \n \t${inner}\r\n\t d </table>\n\n`;
    const stats = { pages: 0, tables: 0, spansDropped: 0, gfm: 0, textFallback: 0, escapedPages: 0, rawRegions: 0, rawReasons: {}, vmMs: 0, vmCalls: 0 } as VisionTableStats;
    let started = performance.now();
    const [out] = renderVisionTablePages([page], [[{ k: "raw", from: 0, to: page.length, reason: "nesting" }]], stats);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(stats.rawRegions).toBe(1);
    // Line-edge blanks and the region's own edge newlines go; everything inside a line stays.
    expect(out).toBe(`&lt;table&gt;\na${" ".repeat(60_000)}b${"\n".repeat(60_000)}c\r\nd &lt;\\/table&gt;`);
    started = performance.now();
    const blanks = `<!--${" ".repeat(60_000)}x docslurp:visual`;
    expect(neutralizeReservedMarkers(blanks)).toBe(blanks);
    expect(performance.now() - started).toBeLessThan(1500);
    for (const marker of ["<!-- docslurp:visual -->", "<!--/docslurp:visual-->", "<!-- \t/ \tDocSlurp:visual -->", "<!--docslurp:x"]) {
      expect(neutralizeReservedMarkers(marker)).toBe(marker.replace("<!--", "<!\u200b--"));
    }
    expect(neutralizeReservedMarkers("<!-- // docslurp:x -->")).toBe("<!-- // docslurp:x -->");
  });

  it("model cell text never becomes raw HTML on the GFM, raw-region or text paths", () => {
    const wide = `<table><tr>${Array.from({ length: 101 }, (_, i) => `<td>c${i}&lt;img src=x onerror=1&gt;</td>`).join("")}</tr></table>`;
    const [out] = renderVisionTablePages([wide], [guestModule.readVisionTables(wide)]);
    expect(out).not.toMatch(/<img/i);
    expect(out).toContain("c100&lt;img src\\=x onerror\\=1&gt;");
  });
});

describe("native comparison budget", () => {
  it("separates compact grids and skips an over-limit comparison without losing later grids", async () => {
    const runner = vmRunner();
    runner.run.mockRejectedValueOnce(new Error("vision table result exceeds limit"));
    const grid = (value: string) => "<table><tr><td>" + value.repeat(14_000) + "</td></tr></table>";
    const result = await normalizedNativeTables([grid("a"), grid("b"), grid("b")], runner);
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2);
    expect(result[0]).toContain("b".repeat(14_000));
  });

  it("does not silently ignore an unavailable VM", async () => {
    const runner = vmRunner();
    runner.run.mockRejectedValueOnce(new Error("VM unavailable"));
    await expect(normalizedNativeTables(["<table><tr><td>1</td></tr></table>"], runner)).rejects.toThrow("VM unavailable");
  });
});
