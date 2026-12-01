/** General Markdown repair for page transcriptions whose pipe tables lost their header delimiter row. */

const PIPE_ROW = /^\s*\|.*\|\s*$/;
const DELIMITER_CELL = /^:?-+:?$/;

/** Called for rows that start and end with a pipe. */
function isDelimiterRow(row: string): boolean {
  if (/[^\s|:-]/.test(row)) return false;
  return row.trim().slice(1, -1).split("|").every((cell) => DELIMITER_CELL.test(cell.trim()));
}

function cellCount(row: string): number {
  const inner = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).length;
}

/**
 * Inserts a `| --- |` delimiter after the first row of a run of two or more `|`-bounded rows that has
 * none, so the run renders as a GFM table instead of literal text. Runs that already have a delimiter
 * row anywhere, single pipe lines and fenced code are left as they are.
 */
export function insertMissingTableDelimiters(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !PIPE_ROW.test(line)) {
      out.push(line);
      i++;
      continue;
    }
    let end = i;
    let hasDelimiter = false;
    while (end < lines.length && PIPE_ROW.test(lines[end]!)) {
      hasDelimiter ||= isDelimiterRow(lines[end]!);
      end++;
    }
    out.push(line);
    if (end - i >= 2 && !hasDelimiter) out.push(`|${" --- |".repeat(cellCount(line))}`);
    for (let row = i + 1; row < end; row++) out.push(lines[row]!);
    i = end;
  }
  return out.join("\n");
}
