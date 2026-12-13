/** An optional reading copy. Keep the full Markdown for figures, equations, tables and provenance.
 * Pass only the matching, equally authorized native PDF layer from this document version.
 * This is a transcription heuristic, never a redaction filter.
 */
export function textFirstMarkdown(markdown: string, format: string, nativeMarkdown?: string): string {
  if (format === "docx" || format === "xlsx") {
    for (const marker of [
      "\n## Spreadsheet formula source\n\nFormulas are source expressions. Cached values were stored by the workbook author; they have not been recalculated.",
      "\n## Office source context\n\nSource-authored metadata and structural context; links were not fetched, charts were not rendered, and formulas were not recalculated.",
    ]) {
      const at = markdown.indexOf(marker);
      if (at >= 0) markdown = markdown.slice(0, at + 1);
    }
    return markdown;
  }
  if (format !== "pdf" || markdown.includes("```") || markdown.includes("~~~")) return markdown;
  const pages = markdown.split("\f");
  const layers = nativeMarkdown?.split("\f");
  return pages.map((page, index) => {
    const native = layers?.length === pages.length ? layers[index] : undefined;
    return withoutEstimates(native && preferLayer(native, page) ? native : page);
  }).join("\f");
}

function words(s: string): string[] {
  return s.replace(/<[^<>]+>/g, " ").toLowerCase().match(/\p{L}{2,}/gu) ?? [];
}

function preferLayer(native: string, page: string): boolean {
  if (native === page || /[\ufffd\ue000-\uf8ff]/u.test(native)) return false;
  if (!/\b(?:charts?|graphs?|legend|axis|plotted|approximate|series|diagrams?)\b|≈|→/i.test(page)) return false;
  if (page.includes("$$") && !native.includes("$$")) return false;
  const source = words(native);
  if (source.length < 20) return false;
  const counts = new Map<string, number>();
  for (const word of words(page)) counts.set(word, (counts.get(word) ?? 0) + 1);
  let matches = 0;
  for (const word of source) {
    const left = counts.get(word) ?? 0;
    if (left > 0) {
      matches++;
      counts.set(word, left - 1);
    }
  }
  return matches >= 0.7 * source.length;
}

function withoutEstimates(page: string): string {
  const lines = page.split("\n");
  const out: string[] = [];
  const pipe = (line: string) => {
    const s = line.trim();
    return s.length >= 2 && s.startsWith("|") && s.endsWith("|");
  };
  for (let i = 0; i < lines.length;) {
    let line = lines[i++]!;
    if (pipe(line)) {
      const start = i - 1;
      while (i < lines.length && pipe(lines[i]!)) i++;
      const rows = lines.slice(start + 2, i);
      if (rows.length >= 2 && /^[ |:\t-]+$/.test(lines[start + 1]!) &&
        rows.filter(row => /\bapproximate(?:ly)?\b|≈/i.test(row) && /\d/.test(row)).length >= rows.length * 0.75) continue;
      for (let j = start; j < i; j++) out.push(lines[j]!);
      continue;
    }
    if (/^(?:\*{0,2}chart[: ]|figure \d+)/i.test(line)) {
      let at = line.toLowerCase().indexOf("approximate values:");
      if (at >= 0 && (line.slice(at).match(/\d\s*[:≈]\s*[-−]?\d/g) ?? []).length >= 3) {
        if (line[at - 1] === "(" && line.endsWith(")")) at--;
        line = line.slice(0, at);
      }
    }
    out.push(line);
  }
  return out.join("\n");
}
