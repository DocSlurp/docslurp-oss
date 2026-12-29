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

// Only normalize groups of exactly three digits before a two-digit US decimal fraction.
const US_DECIMAL = /^([+\-−(\p{Sc}]*\d{1,3}(?:(?:,[ \u00a0\u202f]?|[ \u00a0\u202f])\d{3})+\.\d{2}[\p{Sc})]*)$/u;

function comparableAmount(token: string): string {
  return US_DECIMAL.test(token) ? token.replace(/[, \u00a0\u202f]/gu, "") : token;
}

function* rowKeys(tokens: readonly string[]): Generator<[string, string]> {
  if (tokens.length < 5 || tokens.length > MAX_ROW_TOKENS) return;
  const folded = tokens.map((token) => comparableAmount(token).toLowerCase());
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


/** Key for the same changed or missing digit inside a shared padded prefix. */
function paddedEdit(read: string, source: string): string | null {
  if (!/^0[0-9]{11,}$/.test(read) || !/^0[0-9]{11,}$/.test(source)) return null;
  const omitted = source.length === read.length + 1;
  if (!omitted && read.length !== source.length) return null;
  let index = 0;
  while (index < read.length && read[index] === source[index]) index++;
  if (index < 4 || index === read.length || read.slice(index + (omitted ? 0 : 1)) !== source.slice(index + 1)) return null;
  return [read.length, read.slice(0, index), omitted ? "" : read[index], source[index]].join(":");
}

/** Correct whole identifier cells only when the other tokens identify one row in both reads. */
export function corroborateTableIdentifiers(pageText: string, tables: readonly VisionTableRow[][]): VisionTableRow[][] {
  const sourceRows = new Map<string, { value: string; tokens: string[] } | null>();
  for (const line of pageText.slice(0, MAX_COMPARED_CHARS).split("\n")) {
    const nativeHtml = /^\s*<tr\b[^<>]*>/i.test(line) && /<\/tr>\s*$/i.test(line);
    const tokens = tableCorroborationTokens(line, nativeHtml);
    for (const [key, value] of rowKeys(tokens)) {
      sourceRows.set(key, sourceRows.has(key) ? null : { value, tokens });
    }
  }
  if (!sourceRows.size) return [...tables];

  const readRows = new Map<string, number>();
  const evidence = tables.map((rows) => rows.map((row) => {
    const cellTokens = row.cells.map((cell) => {
      const text = cell.t.trim();
      return US_DECIMAL.test(text) ? [text] : tableCorroborationTokens(text);
    });
    const tokens = cellTokens.flat();
    const amountColumns = new Map<number, number>();
    let offset = 0;
    for (const [column, parts] of cellTokens.entries()) {
      if (!row.cells[column]!.h && parts.length === 1 && comparableAmount(parts[0]!) !== parts[0]!
          && /[ \u00a0\u202f]/u.test(parts[0]!)) amountColumns.set(column, offset);
      offset += parts.length;
    }
    const matches = new Map<string, string>();
    for (const [key, value] of rowKeys(tokens)) {
      if (!sourceRows.has(key)) continue;
      readRows.set(key, (readRows.get(key) ?? 0) + 1);
      if (tokens.indexOf(value) === tokens.lastIndexOf(value)) matches.set(key, value);
    }
    return { matches, amountColumns };
  }));

  return tables.map((rows, tableIndex) => {
    const substitutions = new Map<string, Set<string>>();
    const candidates = rows.map((row, rowIndex) => {
      if (row.head) return [];
      const matches = [];
      const { matches: rowMatches, amountColumns } = evidence[tableIndex]![rowIndex]!;
      for (const [key, value] of rowMatches) {
        const witness = sourceRows.get(key);
        if (!witness || readRows.get(key) !== 1) continue;
        const column = row.cells.findIndex((cell) => !cell.h && cell.t.trim() === value);
        if (column < 0) continue;
        const source = witness.value;
        const direct = value === source || differsByRepeatedDigit(value, source);
        const edit = direct ? null : paddedEdit(value, source);
        if (!direct && !edit) continue;
        if (value === source && !amountColumns.size) continue;
        matches.push({ value, source, group: edit === null ? null : column + ":" + edit, column, witness });
      }
      // Never combine evidence from different native rows or use it to corroborate another edit.
      if (matches.length !== 1) return [];
      const { value, group } = matches[0]!;
      if (group !== null) {
        // The group includes the column, so distinct identifiers necessarily come from distinct rows.
        const witnesses = substitutions.get(group) ?? new Set<string>();
        witnesses.add(value);
        substitutions.set(group, witnesses);
      }
      return matches;
    });
    let changed = false;
    const revised = rows.map((row, rowIndex) => {
      const [match] = candidates[rowIndex]!;
      if (!match || (match.group !== null && substitutions.get(match.group)!.size < 2)) return row;
      const { amountColumns } = evidence[tableIndex]![rowIndex]!;
      let rowChanged = false;
      const cells = row.cells.map((cell, column) => {
        const amountIndex = amountColumns.get(column);
        const replacement = column === match.column ? match.source
          : amountIndex === undefined ? undefined : match.witness.tokens[amountIndex];
        if (!replacement || replacement === cell.t.trim()) return cell;
        rowChanged = true;
        return { ...cell, t: replacement };
      });
      changed ||= rowChanged;
      return rowChanged ? { ...row, cells } : row;
    });
    return changed ? revised : rows;
  });
}
