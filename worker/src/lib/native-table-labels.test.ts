import { describe, expect, it } from "vitest";
import { preserveNativeLabels } from "./native-table-labels.js";

function row(head: boolean, ...values: string[]) {
  return { head, cells: values.map(t => ({ t, h: head, rs: 1, cs: 1 })) };
}
const north = row(false, "North", "32", "45");
const south = row(false, "South", "18", "21");

describe("corroborating extracted labels", () => {
  it("uses an adjacent standalone title only with a matching blank corner", () => {
    const read = [row(true, "Orders", "East", "West"), north, south];
    const source = [row(true, "", "East", "West"), north, south];
    expect(preserveNativeLabels(read, source, "Orders")).toEqual(source);
    expect(preserveNativeLabels(read, source, "Elsewhere")).toBe(read);
    expect(preserveNativeLabels(read, [row(true, "Branch", "East", "West"), north, south], "Orders")).toBe(read);
  });

  it("keeps both header tiers when the labels were moved to the first row", () => {
    const group = row(true, "Branch", "Orders");
    group.cells[0]!.rs = 2;
    group.cells[1]!.cs = 2;
    const source = [group, row(true, "East", "West"), north, south];
    const read = [row(true, "Branch", "Orders"), row(false, "North", "East: 32", "West: 45"), south];
    read[0]!.cells[1]!.cs = 2;
    expect(preserveNativeLabels(read, source, "")).toBe(source);
    const shiftedLabels = [read[0]!, row(false, "East: North", "West: 32", "45"), south];
    expect(preserveNativeLabels(shiftedLabels, source, "")).toBe(shiftedLabels);
    const shifted = row(false, "South", "18", "21");
    shifted.cells[1]!.cs = 2;
    expect(preserveNativeLabels(read, [...source.slice(0,3), shifted], "")).toBe(read);
    expect(preserveNativeLabels(read, [...source.slice(0,3), north], "")).toBe(read);
  });

  it("keeps repeated header spelling from a fully aligned grid without rewriting model numbers", () => {
    const header = (name: string) => row(true, "Area", "Current " + name + " schedule", "Next " + name + " schedule");
    const source = [row(true, "Orders"), header("pickup"), north, south];
    const read = [header("pickupp"), north, south];
    expect(preserveNativeLabels(read, source, "")[0]).toEqual(header("pickup"));
    for (const suffix of ["1", "+", "-", "A", "s"]) {
      const variant = [header("pickup" + suffix), north, south];
      expect(preserveNativeLabels(variant, source, "")).toBe(variant);
    }
  });

  it("requires matching index headings, page numbers and multiple section labels", () => {
    const index = (sep: string) => [row(true, "Section", "Pages"), row(false, "1 " + sep + " Cards", "1–2"), row(false, "2 " + sep + " Jackets", "3–4")];
    const source = index("·"), read = index("-");
    expect(preserveNativeLabels(read, source, "")).toEqual(source);
    expect(preserveNativeLabels(read, [row(true, "Inventory", "Qty"), ...source.slice(1)], "")).toBe(read);
    expect(preserveNativeLabels(read, [source[0]!, source[1]!, source[1]!], "")).toBe(read);
  });
});
