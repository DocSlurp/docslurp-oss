import type { VisionTableRow } from "../pipeline/vision-tables-guest.js";

type Rows = VisionTableRow[];
const terms = (s: string) => s.replace(/[–—]/g, "-").split(/\s+/u).filter(Boolean);
const tokens = (row: VisionTableRow) => row.cells.flatMap(c => terms(c.t));
function bag(words: string[]) {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}
function missing(words: string[], reference: Map<string, number>) {
  const left = new Map(reference);
  return words.filter(w => {
    const n = left.get(w) ?? 0;
    if (!n) return true;
    left.set(w, n - 1);
    return false;
  });
}

/** Split only a corroborated run in a VM-validated grid. Preserve all surrounding rows. */
export function recoverRowRun(source: Rows, read: Rows): Rows[] | undefined {
  // A metadata field repeated across header cells belongs above the clean grid.
  if (source[0]?.head && read[0]?.head && read.length >= 4 && source.length === read.length &&
      source[0].cells.length === read[0].cells.length && read[0].cells.length >= 4 &&
      JSON.stringify(source.slice(1)) === JSON.stringify(read.slice(1))) {
    const prefixes = read[0].cells.map((c,i) => {
      const text = source[0]!.cells[i]!.t;
      return c.t && text.endsWith(" " + c.t) ? text.slice(0, -c.t.length - 1) : "";
    });
    if (prefixes[0]?.endsWith(":") && prefixes[1] && prefixes.slice(1).every(v => v === prefixes[1])) {
      const cells = prefixes.slice(0,2).map(t => ({ h:false, rs:1, cs:1, t }));
      return [[{ head:false, cells }], read];
    }
  }
  const labels = (row: VisionTableRow, i: number) => JSON.stringify(row.cells.map(c => i ? c.t : c.t.replace(/[()]/g, "")));
  if (source.length === read.length + 1 && source[0]?.head && tokens(source[0]).length > 0 &&
      source[0].cells.filter(c => c.t).length === 1 && read[0]?.head && read.length >= 4 &&
      read.every((r,i) => labels(r,i) === labels(source[i+1]!,i) &&
        source[i+1]!.cells.every(c => c.rs === 1))) return [[source[0]], read];
  if (read.length >= 4 && read[0]?.head && source.length > read.length &&
      read.every(r => r.cells.length === 2) && source.every(r => r.cells.every(c => c.rs === 1))) {
    const keys = source.map(r => JSON.stringify(tokens(r)));
    const pattern = read.map(r => JSON.stringify(tokens(r)));
    const first = keys.indexOf(pattern[0]!);
    if (first > 0 && keys.lastIndexOf(pattern[0]!) === first &&
        pattern.every((k,i) => keys[first+i] === k && source[first+i]!.cells.filter(c => c.t).length === 1))
      return [source.slice(0,first), read, source.slice(first+read.length)].filter(rows => rows.length);
  }
  if (source.length < 4 || read.length < 5 || !read[0]?.head || source.some(r => r.cells.some(c => c.rs > 1))) return;
  const original = source.map(tokens);
  const native = bag(original.flat());
  const normalized = read.map(r => ({ ...r, cells: r.cells.map(c => {
    const tight = c.t.replace(/([.,]) +(?=\d)/g, "$1");
    return /^-?\$\d{1,3}(?:,\d{3})*\.\d{2}$/.test(tight) && native.has(tight) ? { ...c, t: tight } : c;
  }) }));
  const words = normalized.flatMap(tokens);
  if (words.length < 30) return;
  const counts = bag(words);
  const matches = original.map(row => row.length > 0 && row.filter(w => counts.has(w)).length >= row.length * 0.8);
  const start = matches.indexOf(true), end = matches.lastIndexOf(true) + 1;
  if (start < 0 || end - start < 3 || matches.slice(start,end).includes(false)) return;
  const run = original.slice(start,end).flat();
  // A grouped label repeated in each child can instead span those children.
  const parent = normalized[0]!.cells.at(-1)!;
  if (start === 0 && source[0]?.head && parent.cs > 1 && normalized[1]?.head &&
      source[0].cells.slice(-parent.cs).length === parent.cs &&
      source[0].cells.slice(-parent.cs).every(c => c.t.startsWith(parent.t + " "))) {
    for (const term of terms(parent.t)) counts.set(term, (counts.get(term) ?? 0) + parent.cs - 1);
  }
  const absent = missing(run, counts), extra = missing(words, bag(run));
  if (absent.length !== extra.length || absent.length > 2 || absent.length > run.length * 0.02) return;
  // Keep the native spelling of a uniquely aligned identifier. Never infer amounts.
  const edits = new Map<string,string>();
  for (const word of new Set(extra)) {
    if (!/^[A-Z0-9()-]+$/.test(word) || !/[A-Z]/.test(word) || !/\d/.test(word) || native.has(word)) return;
    const candidates = [...new Set(absent)].filter(v => ((v.length === word.length &&
      [...v].filter((c,i) => c !== word[i]).length === 1) || (word.length === v.length + 1 && word.length <= 40 &&
      [...word].some((c,i) => /[A-Z]/.test(c) && word.slice(0,i) + word.slice(i+1) === v))) && /^[A-Z0-9()-]+$/.test(v));
    if (candidates.length !== 1) return;
    edits.set(word, candidates[0]!);
  }
  let restored = normalized.map(r => ({ ...r, cells: r.cells.map(c => ({ ...c,
    t: c.t.replace(/\S+/gu, w => edits.get(w) ?? w) })) }));
  if (run.length !== words.length) {
    if (start || !source[0]?.head || !normalized[1]?.head || normalized[2]?.head ||
        source[0].cells.length !== normalized[2]?.cells.length) return;
    restored = [source[0], ...restored.slice(2)];
  }
  const originals = new Map<string,string>();
  for (const r of source.slice(start,end)) for (const c of r.cells) {
    const key = c.t.replace(/[–—]/g, "-");
    if (originals.has(key) && originals.get(key) !== c.t) return;
    originals.set(key,c.t);
  }
  restored = restored.map(r => ({ ...r, cells: r.cells.map(c => ({ ...c, t: originals.get(c.t) ?? c.t })) }));
  if (missing(run, bag(restored.flatMap(tokens))).length) return;
  // Require ordered column evidence for packed rows, including every amount.
  const rows = source.slice(start, end);
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const byColumn = (grid: Rows, i: number) => grid.flatMap(r => terms(r.cells[i]?.t ?? ""));
  const money = (ts: string[]) => ts.filter(t => /\p{Sc}/u.test(t));
  if (rows.length === restored.length && rows.every((r,i) => r.cells.length === restored[i]!.cells.length)) {
    if (!rows.every((r,i) => r.cells.every((c,j) => c.t === restored[i]!.cells[j]!.t))) return;
  } else if (!same(run, restored.flatMap(tokens))) {
    if (rows.every(r => r.cells.length === restored[0]!.cells.length) &&
        restored.every(r => r.cells.length === restored[0]!.cells.length)) {
      if (!restored[0]!.cells.every((_,i) => same(byColumn(rows,i), byColumn(restored,i)))) return;
    } else {
      if (!money(run).length || !same(money(run), money(restored.flatMap(tokens)))) return;
      let offset = 0;
      for (const row of restored) {
        const expected = tokens(row);
        const group: string[] = [];
        while (offset < rows.length && group.length < expected.length) group.push(...tokens(rows[offset++]!));
        if (group.length !== expected.length || missing(group, bag(expected)).length) return;
      }
    }
  }
  if (!start && end === source.length && !edits.size && read.every((r,i) =>
      r.cells.every((c,j) => c.t === normalized[i]!.cells[j]!.t))) return;
  return [source.slice(0,start), restored, source.slice(end)].filter(rows => rows.length);
}

/** A validated two-column read may occupy the left side of rows with prose on the right. */
export function splitProseTail(tail: Rows, second: Rows): Rows[] | undefined {
  if (tail.length > 64 || second.length > 64) return;
  if (second.length < 4 || !second[0]?.head || second.some(r => r.cells.length !== 2)) return;
  const expected = second.flatMap(tokens);
  for (let i = 0; i < tail.length; i++) {
    const rest: Rows = [];
    let cursor = 0;
    for (const row of tail.slice(i)) {
      const line = row.cells.flatMap(c => c.t.split(/\s+/u).filter(Boolean));
      let n = 0;
      while (n < line.length && line[n] === expected[cursor]) { n++; cursor++; }
      // Prose is a single trailing text cell or the remainder of one
      // packed cell. Never detach a second set of structured columns.
      const finalCell = row.cells.filter(c => c.t.trim()).at(-1);
      if (!n || !finalCell || line.length === n || line.length - n > terms(finalCell.t).length ||
          line.slice(n).some(w => /\p{Sc}/u.test(w))) break;
      rest.push({ head: false, cells: [{ t: line.slice(n).join(" "), h: false, rs: 1, cs: 1 }] });
    }
    if (cursor === expected.length && rest.length === tail.length - i &&
        rest.filter(r => terms(r.cells[0]!.t).filter(w => /\p{L}/u.test(w)).length >= 3).length >= 2)
      return [tail.slice(0,i), second, rest].filter(rows => rows.length);
  }
  return;
}

/** Same aligned body and same figures, but a value moved between cells.
 * Include empty cells and compare each column position, even for partial reads. */
export function shiftedFigures(source: Rows, read: Rows): boolean {
  const body = read.filter(r => !r.head);
  if (body.length < 2 || body.length > source.length) return false;
  const aligned = source.filter(r => !r.head);
  const keys = [
    (row: VisionTableRow) => row.cells[0]?.t,
    (row: VisionTableRow) => row.cells[1]?.t,
    (row: VisionTableRow) => JSON.stringify(row.cells.slice(0,2).map(c => c.t)),
  ];
  const moved = (originals: (VisionTableRow | null | undefined)[]) => {
    const before: string[] = [], after: string[] = [];
    for (const [index,row] of body.entries()) {
      const original = originals[index];
      if (!original || original.cells.length !== row.cells.length) return false;
      for (const [i, cell] of row.cells.entries()) {
        const old = original.cells[i]!;
        if (old.rs !== cell.rs || old.cs !== cell.cs) return false;
        if (old.t === cell.t) continue;
        before.push(old.t);
        after.push(cell.t);
      }
    }
    return before.some(v => /\d/.test(v)) && JSON.stringify(before.sort()) === JSON.stringify(after.sort());
  };
  if (moved(aligned)) return true;
  return keys.some(key => {
    const anchors = new Map<string, VisionTableRow | null>();
    for (const row of source) {
      const name = key(row);
      if (name) anchors.set(name, anchors.has(name) ? null : row);
    }
    return moved(body.map(row => anchors.get(key(row) ?? "")));
  });
}
