import type { VisionTableRow } from "../pipeline/vision-tables-guest.js";

type Rows = VisionTableRow[];
const words = (row: VisionTableRow) => row.cells.map(c => c.t.trim()).filter(Boolean);
const key = (row: VisionTableRow) => JSON.stringify(row.cells.map(c => [c.t, c.rs, c.cs]));
const section = /^(\d+) - (\p{L}.*)$/u;

/** Use only VM-validated grids, preserving the candidate's repaired geometry. */
export function preserveNativeLabels(read: Rows, native: Rows, precedingLine: string): Rows {
  const first = read[0];
  const source = native[0];
  if (!first?.head || !source || first.cells.length < 2) return read;
  const corner = first.cells[0]!.t.trim();
  if (corner && precedingLine === corner && source.head && source.cells[0]?.t === ""
      && source.cells.length === first.cells.length && read.length === native.length
      && first.cells.slice(1).every((c,i) => c.t && c.t === source.cells[i+1]!.t)
      && read.slice(1).every((row,i) => row.cells[0]?.t && row.cells[0].t === native[i+1]?.cells[0]?.t)) {
    return [{ ...first, cells: [{ ...first.cells[0]!, t: "" }, ...first.cells.slice(1)] }, ...read.slice(1)];
  }

  // A second header tier was folded into prefixes on the first body row.
  if (source.head && native[1]?.head && !read[1]?.head && read.length + 1 === native.length
      && JSON.stringify(source.cells.map(c => c.t)) === JSON.stringify(first.cells.map(c => c.t)) && native.length >= 4) {
    const children = words(native[1]);
    const prefixes: string[] = [];
    const columns = source.cells.flatMap((c,i) => Array.from({ length: c.cs }, () => ({ c, i })));
    const childColumns = columns.flatMap(({ c }, i) => c.rs === 1 ? [i] : []);
    if (childColumns.length !== children.length || native[1].cells.some(c => !c.t || c.cs !== 1 || c.rs !== 1)
        || first.cells.some((c,i) => c.cs !== source.cells[i]?.cs || c.rs !== 1)
        || read[1]?.cells.length !== columns.length || read[1].cells.some(c => c.cs !== 1)) return read;
    const same = read.slice(1).every((row,i) => {
      const original = native[i+2]!;
      return !original.head && row.cells.length === original.cells.length && row.cells.every((cell,j) => {
        const value = original.cells[j]!.t;
        if (cell.rs !== original.cells[j]!.rs || cell.cs !== original.cells[j]!.cs) return false;
        if (cell.t === value) return true;
        if (i || !value || !cell.t.endsWith(": " + value)) return false;
        if (childColumns[prefixes.length] !== j) return false;
        prefixes.push(cell.t.slice(0, -value.length-2));
        return true;
      });
    });
    if (same && children.length >= 2 && JSON.stringify(prefixes) === JSON.stringify(children)) return native;
  }

  // A caption can occupy the native header, with the real labels in the first body row.
  // Require the entire remaining body to agree before restoring a repeated word.
  if (native.length === read.length + 1 && read.length >= 3 && words(source).length === 1
      && native[1]!.cells.length === first.cells.length && read.slice(1).every((row,i) => key(row) === key(native[i+2]!))) {
    const changes: string[] = [];
    const cells = first.cells.map((cell,i) => {
      const before = native[1]!.cells[i]!.t;
      const parts = cell.t.split(" ");
      const prior = before.split(" ");
      if (parts.length < 3 || parts.length !== prior.length) return cell;
      const diffs = parts.filter((word,j) => word !== prior[j]);
      if (diffs.length !== 1) return cell;
      const j = parts.findIndex((word,k) => word !== prior[k]);
      if (!/^\p{L}{4,}$/u.test(prior[j]!) || !/^\p{L}+$/u.test(parts[j]!) || !parts[j]!.startsWith(prior[j]!) || parts[j]!.length !== prior[j]!.length + 1) return cell;
      const word = prior[j]!;
      const suffix = parts[j]!.slice(-1);
      if (suffix !== word.slice(-1) && (!/^\p{Lo}$/u.test(suffix) || !words(source)[0]!.split(" ").includes(word))) return cell;
      changes.push(parts[j]!);
      return { ...cell, t: before };
    });
    if (changes.length >= 2 && new Set(changes).size === 1) return [{ ...first, cells }, ...read.slice(1)];
  }

  // Only punctuation changes here. Keep the read's geometry, including any
  // correction to empty padding columns in the source index.
  const indexKey = (row: VisionTableRow) => JSON.stringify(words(row));
  if (indexKey(source) !== indexKey(first) || native.length !== read.length) return read;
  const anchors = new Set(native.map(indexKey));
  if (anchors.size !== native.length) return read;
  let edits = 0;
  const revised = read.map((row,i) => {
    if (row.head || row.cells.length < 2 || !section.test(row.cells[0]!.t)) return row;
    const label = row.cells[0]!.t.replace(section, "$1 · $2");
    const corrected = { ...row, cells: [{ ...row.cells[0]!, t: label }, ...row.cells.slice(1)] };
    if (anchors.has(indexKey(row)) || indexKey(native[i]!) !== indexKey(corrected) || words(row).length < 2) return row;
    edits++;
    return corrected;
  });
  return edits >= 2 ? revised : read;
}
