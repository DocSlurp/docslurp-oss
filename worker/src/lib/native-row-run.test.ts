import { expect, it } from "vitest";
import { recoverRowRun, shiftedFigures, splitProseTail } from "./native-row-run.js";

const row = (head: boolean, ...values: string[]) =>
  ({ head, cells: values.map(t => ({ t, cs: 1, rs: 1, h: head })) });
const header = row(true, "Item", "Shipping location", "Quantity", "Amount");
const items = Array.from({length: 6}, (_, i) => row(false, "GPU-" + i, "East warehouse", String(i), "$350.00"));
const read = [header, ...items];
const note = row(false, "Hold for customs", "", "", "");
const native = [header, ...items, note];

it("keeps residual rows intact beside a corroborated grid", () => {
  expect(recoverRowRun(native, read)).toEqual([read, [note]]);
  expect(recoverRowRun([note, ...read], read)).toEqual([[note], read]);
});
it("refuses a missing amount, ambiguous runs and crossing spans", () => {
  expect(recoverRowRun(native, [...read.slice(0,-1), row(false,"GPU-5","East warehouse","5","$351.00")])).toBeUndefined();
  expect(recoverRowRun([...native, ...native], read)).toBeUndefined();
  const crossing = structuredClone(native);
  crossing[1]!.cells[0]!.rs = 2;
  expect(recoverRowRun(crossing, read)).toBeUndefined();
});

it("refuses amounts moved from one line item to another", () => {
  const original = structuredClone(native);
  original[1]!.cells[3]!.t = "$220.00";
  const moved = structuredClone(read);
  moved[2]!.cells[3]!.t = "$220.00";
  expect(recoverRowRun(original, moved)).toBeUndefined();
});

it("checks blank positions before falling back to ordinary placement", () => {
  const original = structuredClone(native);
  original[1]!.cells[3]!.t = "";
  const moved = structuredClone(read);
  moved[2]!.cells[3]!.t = "";
  expect(shiftedFigures(original, moved)).toBe(true);
  expect(recoverRowRun(original, moved)).toBeUndefined();
});

it("bounds adjacent prose matching and preserves punctuation", () => {
  const right = [row(true, "Model", "Count"), ...items.map((_,i) => row(false, "GPU-" + i, String(i)))];
  const tail = [note, ...right.map(r => row(false, ...r.cells.map(c => c.t), "Hold for customs—today"))];
  expect(splitProseTail(tail,right)?.at(-1)?.[0]?.cells[0]?.t).toBe("Hold for customs—today");
  expect(splitProseTail(Array(1000).fill(tail[1]), right)).toBeUndefined();
});

it("uses the item identifier when a site name repeats", () => {
  const site = native.map(r => row(r.head, "East", ...r.cells.map(c => c.t)));
  site[1]!.cells[4]!.t = "";
  const changed = structuredClone(site.slice(0,-1));
  changed[1]!.cells[4]!.t = "$350.00";
  changed[2]!.cells[4]!.t = "";
  expect(shiftedFigures(site, changed)).toBe(true);
});

it("retains repeated metadata once, above the matching item grid", () => {
  const packed = row(true, "Terms: Item", "Net 30 Shipping location", "Net 30 Quantity", "Net 30 Amount");
  const recovered = recoverRowRun([packed, ...items], read);
  expect(recovered).toEqual([[row(false, "Terms:", "Net 30")], read]);
});

it("blocks swapped charges even when only the combined key is unique", () => {
  const grid = [row(true,"Site","SKU","Price"), ...items.map((_,i) =>
    row(false, i%2 ? "West" : "East", String(Math.floor(i/2)), String(100+i)))];
  const altered = structuredClone(grid);
  altered[1]!.cells[2]!.t = "101";
  altered[2]!.cells[2]!.t = "100";
  expect(shiftedFigures([...grid,note], altered)).toBe(true);
});

it("does not detach prices and currencies as prose", () => {
  const read = [row(true, "Model","Stock"),row(false,"Jacket","32"),row(false,"Coat","44"),row(false,"Vest","51")];
  const tail = read.map((r,i) => row(false,...r.cells.map(c => c.t), i ? "USD" : "Unit", i ? "600" : "Cost"));
  expect(splitProseTail(tail, read)).toBeUndefined();
});

it("separates a headerless price grid from adjacent dispatch instructions", () => {
  const rows = [row(false,"Jacket","$9.00"), row(false,"GPU","$9.00"), row(false,"Total","$18.00")];
  const packed = rows.map(r => row(false, r.cells.map(c => c.t).join(" ") + " Ship only on next dispatch"));
  expect(splitProseTail(packed,rows)?.[0]).toEqual(rows);
});

it("keeps numeric, currency and percentage suffixes attached to their items", () => {
  const read = [row(false,"Jacket","32"),row(false,"Coat","44"),row(false,"Vest","51")];
  for (const suffix of ["USD 900 per unit", "900 per unit", "EUR each per shipment", "discount ５% per item"]) {
    const packed = read.map(r => row(false,...r.cells.map(c => c.t), "", suffix));
    expect(splitProseTail(packed, read)).toBeUndefined();
  }
});
