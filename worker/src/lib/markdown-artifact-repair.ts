/**
 * Post-extraction structural Markdown artifact repairs for plain prose:
 * - merges consecutive same-level ATX headings split across a wrapped title line;
 * - rejoins singleton mid-sentence unordered bullets caused by hanging-indent wrapping;
 * - collapses long runs of decorative underscores/dashes/equals rules.
 *
 * Pure linear line pass over extracted text. Leaves fenced code blocks, display math blocks,
 * HTML tables, real multi-item lists, numbered headings, and Setext headings untouched.
 */

const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ATX_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const SECTION_PREFIX = /^(?:\d+(?:\.\d+)*\.?\s|[IVXLC]{1,6}\.\s|(?:section|chapter|part|article|appendix|table|figure|fig\.?)\s+[\dA-Z])/i;
const HEADING_CONTINUATION_TAIL = /(?:\b(?:of|in|for|on|to|and|or|the|a|an|with|by|from|into|over|under|through|between|against|during|without|within|de|du|des|et|la|le|les|und|der|die|das)|[,–—-])$/iu;
const LIST_ITEM_LINE = /^[ \t]{0,3}(?:[-*+•]|\d{1,6}[.)])[ \t]+\S/;
const SINGLE_DASH_BULLET = /^[ \t]{0,3}-[ \t]+(\S.*)$/;
const DECORATIVE_RULE = /^[ \t]*([_—–=])\1{9,}[ \t]*$/;
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
const STRUCTURAL_PROSE_BLOCK = /^(?:[ \t]{0,3}(?:#{1,6}(?:\s|$)|>|<\/?(?:table|tr|td|th|thead|tbody|div|p|ul|ol|li|pre|code|figure|blockquote)\b|!\[|\$\$|\\\[)|[ \t]{4}|\t)/i;

function isPlainProseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 400) return false;
  if (STRUCTURAL_PROSE_BLOCK.test(line)) return false;
  if (LIST_ITEM_LINE.test(line)) return false;
  if (trimmed.startsWith("|") || /\|[ \t]*:?-{3,}:?[ \t]*\|/.test(trimmed)) return false;
  return true;
}

function shouldMergeSplitHeadings(levelA: string, textA: string, levelB: string, textB: string): boolean {
  if (levelA !== levelB) return false;
  if (textA.length + textB.length + 1 > 220) return false;
  if (/[.!?:;]$/.test(textA)) return false;
  if (SECTION_PREFIX.test(textB)) return false;
  if (SECTION_PREFIX.test(textA) && textA.length < 30 && !HEADING_CONTINUATION_TAIL.test(textA)) return false;
  if (/^\p{Ll}/u.test(textB)) return true;
  if (HEADING_CONTINUATION_TAIL.test(textA)) return true;
  return textA.length >= 35 && textB.length >= 4 && !/^(?:abstract|introduction|methods|results|discussion|conclusion|references|acknowledgments|summary)$/i.test(textB);
}

function shouldRejoinMidSentenceBullet(prevLine: string, itemText: string): "range" | "space" | null {
  if (!isPlainProseLine(prevLine)) return null;
  const prev = prevLine.trimEnd();
  if (/[.!?:;]$/.test(prev)) return null;
  // Footnote or numbered sentence item is not a broken continuation.
  if (/^\d+\.\s+\p{Lu}/u.test(itemText)) return null;
  // Numeric range wrapped across a line break: "138-\n\n- 241." -> "138-241."
  if (/\d-$/.test(prev) && /^\d/.test(itemText)) return "range";
  // Open mathematical/punctuation/clause tail followed by numeric, lowercase, or closing delimiter continuation.
  const openOperator = /[<>=+(,[–—-]$/.test(prev);
  const openWord = /\p{Ll}$/u.test(prev);
  if (!openOperator && !openWord) return null;
  if (/^(?:\d|\p{Ll}|[,;)\]])/u.test(itemText)) return "space";
  return null;
}

/** Repair mechanical extraction artifacts on one page's Markdown while preserving all structured blocks. */
export function repairPageMarkdownArtifacts(page: string): string {
  if (!page || !/\S/.test(page)) return page;
  const unified = page.includes("\r") ? page.replace(/\r\n?/g, "\n") : page;
  const lines = unified.split("\n");
  const protectedLine = new Uint8Array(lines.length);

  let fenceChar = "";
  let fenceLen = 0;
  let inMath = false;
  let tableDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fenceChar) {
      protectedLine[i] = 1;
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed.startsWith(fenceChar.repeat(fenceLen)) && /^([`~])\1*$/.test(trimmed)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inMath) {
      protectedLine[i] = 1;
      if (line.includes("$$")) inMath = false;
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const rest = line.slice(fence[0].length);
      if (!(marker[0] === "`" && rest.includes("`"))) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        protectedLine[i] = 1;
        continue;
      }
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      protectedLine[i] = 1;
      const rest = trimmed.slice(2);
      if (!rest.includes("$$")) inMath = true;
      continue;
    }
    const opens = (line.match(/<table\b/gi) ?? []).length;
    const closes = (line.match(/<\/table>/gi) ?? []).length;
    if (tableDepth > 0 || opens > 0) {
      protectedLine[i] = 1;
      tableDepth = Math.max(0, tableDepth + opens - closes);
      continue;
    }
  }

  let changed = false;

  // Pass 1: collapse long decorative underscore/dash/equals rules (preserving Setext heading underlines).
  const pass1: string[] = [];
  const pass1Protected: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!protectedLine[i] && DECORATIVE_RULE.test(line)) {
      const prev = i > 0 ? lines[i - 1]! : "";
      const isSetext = SETEXT_UNDERLINE.test(line) && prev.trim().length > 0 && prev.trim().length <= 120 && !protectedLine[i - 1];
      if (!isSetext) {
        pass1.push("---");
        pass1Protected.push(0);
        changed = true;
        continue;
      }
    }
    pass1.push(line);
    pass1Protected.push(protectedLine[i]!);
  }

  // Pass 2: merge consecutive split same-level headings and rejoin singleton mid-sentence bullets.
  const out: string[] = [];
  const nextNonBlank = (from: number): number => {
    for (let j = from; j < pass1.length; j += 1) {
      if (pass1[j]!.trim()) return j;
    }
    return -1;
  };
  const prevNonBlankOut = (): number => {
    for (let j = out.length - 1; j >= 0; j -= 1) {
      if (out[j]!.trim()) return j;
    }
    return -1;
  };

  for (let i = 0; i < pass1.length; i += 1) {
    const line = pass1[i]!;
    if (pass1Protected[i]) {
      out.push(line);
      continue;
    }

    // Check split heading continuation: `### A` followed by 0-1 blank lines and `### B`.
    const headA = ATX_HEADING.exec(line);
    if (headA) {
      let mergedText = headA[2]!;
      let cursor = i;
      while (true) {
        const nextIdx = nextNonBlank(cursor + 1);
        if (nextIdx === -1 || nextIdx - cursor > 2 || pass1Protected[nextIdx]) break;
        const headB = ATX_HEADING.exec(pass1[nextIdx]!);
        if (!headB || !shouldMergeSplitHeadings(headA[1]!, mergedText, headB[1]!, headB[2]!)) break;
        mergedText = `${mergedText} ${headB[2]!}`;
        cursor = nextIdx;
        changed = true;
      }
      out.push(cursor === i ? line : `${headA[1]!} ${mergedText}`);
      i = cursor;
      continue;
    }

    // Check singleton mid-sentence dash bullet.
    const bullet = SINGLE_DASH_BULLET.exec(line);
    if (bullet) {
      const prevIdx = prevNonBlankOut();
      const nextIdx = nextNonBlank(i + 1);
      const nextIsList = nextIdx !== -1 && LIST_ITEM_LINE.test(pass1[nextIdx]!);
      if (prevIdx !== -1 && out.length - prevIdx <= 2 && !nextIsList) {
        const mode = shouldRejoinMidSentenceBullet(out[prevIdx]!, bullet[1]!);
        if (mode) {
          const joined = mode === "range"
            ? `${out[prevIdx]!.trimEnd()}${bullet[1]!}`
            : `${out[prevIdx]!.trimEnd()} ${bullet[1]!}`;
          out[prevIdx] = joined;
          // Drop blank separator lines between prevIdx and the bullet.
          out.length = prevIdx + 1;
          changed = true;
          continue;
        }
      }
    }

    out.push(line);
  }

  return changed ? out.join("\n") : page;
}

/** Apply {@link repairPageMarkdownArtifacts} page by page on form-feed-separated Markdown. */
export function repairExtractedMarkdownArtifacts(markdown: string): string {
  if (!markdown || !/\S/.test(markdown)) return markdown;
  const pages = markdown.split("\f");
  let changed = false;
  const repaired = pages.map((page) => {
    const next = repairPageMarkdownArtifacts(page);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? repaired.join("\f") : markdown;
}
