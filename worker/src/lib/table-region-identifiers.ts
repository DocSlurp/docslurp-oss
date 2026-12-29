import { tableCorroborationTokens } from "./table-region.js";
import type { VisionTableRow } from "../pipeline/vision-tables-guest.js";

// Both inputs are extracted text. Keep the same comparison budget as table placement.
const MAX_COMPARED_CHARS = 200_000;
const MAX_ROW_TOKENS = 64;
function identifier(token: string): boolean {
  // Mixed letter/digit codes and padded digit strings can be identifiers. Plain quantities and dates cannot.
  return /^[a-z0-9]{10,40}$/i.test(token)
    && (/^0[0-9]{11,}$/.test(token) || (/[a-z]/i.test(token) && /[0-9]/.test(token)));
}

function* rowKeys(tokens: readonly string[]): Generator<[string, string]> {
  if (tokens.length < 5 || tokens.length > MAX_ROW_TOKENS) return;
  const folded = tokens.map((token) => token.toLowerCase());
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!identifier(token)) continue;
    // Corroborate the identifier's position and the other cells, including a number such as an amount or date.
    const context = [...folded];
    context[index] = "";
    if (!context.some((other) => /^[\p{Sc}()+\-−]*\d[\d.,/%\p{Sc}()+\-−]*$/u.test(other))) continue;
    yield [context.join(" "), token];
  }
}

/** Whether one read doubled an adjacent digit in the other read. */
function differsByRepeatedDigit(left: string, right: string): boolean {
  const [short, long] = left.length < right.length ? [left, right] : [right, left];
  if (short.length + 1 !== long.length) return false;
  let index = 0;
  while (index < short.length && short[index] === long[index]) index++;
  const digit = long[index]!;
  return /[0-9]/.test(digit)
    && digit === long[index - 1]
    && short.slice(index) === long.slice(index + 1);
}


/** Key for a single changed digit inside a shared padded prefix. */
function paddedSubstitution(read: string, source: string): string | null {
  if (!/^0[0-9]{11,}$/.test(read) || read.length !== source.length || source[0] !== "0") return null;
  let index = 0;
  while (index < read.length && read[index] === source[index]) index++;
  if (index < 4 || index === read.length || read.slice(index + 1) !== source.slice(index + 1)) return null;
  return read.length + ":" + read.slice(0, index + 1) + ":" + source[index];
}

/** Correct whole identifier cells only when the other tokens identify one row in both reads. */
export function corroborateTableIdentifiers(pageText: string, tables: readonly VisionTableRow[][]): VisionTableRow[][] {
  const sourceRows = new Map<string, string | null>();
  for (const line of pageText.slice(0, MAX_COMPARED_CHARS).split("\n")) {
    for (const [key, value] of rowKeys(tableCorroborationTokens(line))) {
      sourceRows.set(key, sourceRows.has(key) ? null : value);
    }
  }
  if (!sourceRows.size) return [...tables];

  const readRows = new Map<string, number>();
  const evidence = tables.map((rows) => rows.map((row) => {
    const tokens = row.cells.flatMap((cell) => tableCorroborationTokens(cell.t));
    const matches = new Map<string, string>();
    for (const [key, value] of rowKeys(tokens)) {
      if (!sourceRows.has(key)) continue;
      readRows.set(key, (readRows.get(key) ?? 0) + 1);
      if (tokens.indexOf(value) === tokens.lastIndexOf(value)) matches.set(key, value);
    }
    return matches;
  }));

  return tables.map((rows, tableIndex) => {
    const substitutions = new Map<string, Set<string>>();
    const candidates = rows.map((row, rowIndex) => {
      const matches = new Map<string, { source: string; group: string | null }>();
      if (row.head) return matches;
      for (const [key, value] of evidence[tableIndex]![rowIndex]!) {
        const source = sourceRows.get(key);
        if (!source || readRows.get(key) !== 1) continue;
        const column = row.cells.findIndex((cell) => !cell.h && cell.t.trim() === value);
        if (column < 0) continue;
        if (differsByRepeatedDigit(value, source)) {
          matches.set(value, { source, group: null });
          continue;
        }
        const substitution = paddedSubstitution(value, source);
        if (!substitution) continue;
        const group = column + ":" + substitution;
        matches.set(value, { source, group });
      }
      // Never combine evidence from different native rows or use it to corroborate another substitution.
      if (matches.size > 1) return new Map<string, { source: string; group: string | null }>();
      for (const [value, { group }] of matches) {
        if (!group) continue;
        // The group includes the column, so distinct identifiers necessarily come from distinct rows.
        const witnesses = substitutions.get(group) ?? new Set<string>();
        witnesses.add(value);
        substitutions.set(group, witnesses);
      }
      return matches;
    });
    let changed = false;
    const revised = rows.map((row, rowIndex) => {
      const corrections = new Map<string, string>();
      for (const [value, { source, group }] of candidates[rowIndex]!) {
        if (group === null || substitutions.get(group)!.size >= 2) {
          corrections.set(value, source);
        }
      }
      if (!corrections.size) return row;
      let rowChanged = false;
      const cells = row.cells.map((cell) => {
        const replacement = corrections.get(cell.t.trim());
        if (!replacement || cell.h) return cell;
        rowChanged = true;
        return { ...cell, t: replacement };
      });
      changed ||= rowChanged;
      return rowChanged ? { ...row, cells } : row;
    });
    return changed ? revised : rows;
  });
}
