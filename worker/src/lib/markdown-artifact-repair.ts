/**
 * Post-extraction structural Markdown artifact repairs for plain prose:
 * - merges consecutive same-level ATX headings split across a wrapped title line;
 * - rejoins singleton mid-sentence unordered bullets caused by hanging-indent wrapping;
 * - collapses long runs of decorative underscores/dashes/equals rules.
 *
 * Bounded linear pass over extracted text. Leaves fenced code blocks, display math blocks
 * (`$$`, `\[...\]`, `\begin{...}`), HTML tables, real lists, numbered headings, and Setext headings untouched.
 * Kill switch: `DOCSLURP_MARKDOWN_ARTIFACT_REPAIR=off`.
 */

const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const SECTION_PREFIX = /^(?:\d+(?:\.\d+)*\.?\s|[IVXLC]{1,6}\.\s|(?:section|chapter|part|article|appendix|table|figure|fig\.?)\s+[\dA-Z])/i;
const HEADING_CONTINUATION_TAIL = /(?:\b(?:of|in|for|on|to|and|or|the|a|an|with|by|from|into|over|under|through|between|against|during|without|within|de|du|des|et|la|le|les|und|der|die|das)|[,–—-])$/iu;
const LIST_ITEM_LINE = /^[ \t]{0,3}(?:[-*+•]|\d{1,6}[.)])[ \t]+\S/;
const SINGLE_DASH_BULLET = /^[ \t]{0,3}-[ \t]+(\S.*)$/;
const DECORATIVE_RULE = /^[ \t]*([_—–=])\1{9,}[ \t]*$/;
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
const STRUCTURAL_PROSE_BLOCK = /^(?:[ \t]{0,3}(?:#{1,6}(?:\s|$)|>|<\/?(?:table|tr|td|th|thead|tbody|div|p|ul|ol|li|pre|code|figure|blockquote)\b|!\[|\$\$|\\\[)|[ \t]{4}|\t)/i;
const LATEX_ENV_OPEN = /\\begin\{([a-zA-Z]+\*?)\}/;
const MAX_REPAIR_PAGE_CHARS = 256_000;
const MAX_HEADING_LINE_CHARS = 250;

export function markdownArtifactRepairEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.DOCSLURP_MARKDOWN_ARTIFACT_REPAIR?.trim().toLowerCase();
  return !(value === "off" || value === "0" || value === "false");
}

/** Linear, bounded ATX heading parser (no regex backtracking on hostile lines). */
function parseAtxHeading(line: string): { level: string; text: string } | null {
  if (line.length === 0 || line.length > MAX_HEADING_LINE_CHARS || line.charCodeAt(0) !== 0x23) return null;
  let hashes = 0;
  while (hashes < line.length && hashes < 7 && line.charCodeAt(hashes) === 0x23) hashes += 1;
  if (hashes < 1 || hashes > 6 || hashes >= line.length) return null;
  const afterHash = line.charCodeAt(hashes);
  if (afterHash !== 0x20 && afterHash !== 0x09) return null;
  let start = hashes;
  while (start < line.length && (line.charCodeAt(start) === 0x20 || line.charCodeAt(start) === 0x09)) start += 1;
  let end = line.length;
  while (end > start && (line.charCodeAt(end - 1) === 0x20 || line.charCodeAt(end - 1) === 0x09)) end -= 1;
  // Optional closing ATX `#` sequence preceded by space/tab.
  let trimEnd = end;
  while (trimEnd > start && line.charCodeAt(trimEnd - 1) === 0x23) trimEnd -= 1;
  if (trimEnd < end && (trimEnd === start || line.charCodeAt(trimEnd - 1) === 0x20 || line.charCodeAt(trimEnd - 1) === 0x09)) {
    end = trimEnd;
    while (end > start && (line.charCodeAt(end - 1) === 0x20 || line.charCodeAt(end - 1) === 0x09)) end -= 1;
  }
  if (end <= start) return null;
  return { level: line.slice(0, hashes), text: line.slice(start, end) };
}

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
  if (SECTION_PREFIX.test(textA) && !HEADING_CONTINUATION_TAIL.test(textA)) return false;
  // Require explicit syntactic continuation (lowercase continuation or dangling preposition/conjunction/comma/dash).
  if (/^\p{Ll}/u.test(textB)) return true;
  return HEADING_CONTINUATION_TAIL.test(textA);
}

function shouldRejoinMidSentenceBullet(prevLine: string, itemText: string): "range" | "space" | null {
  if (!isPlainProseLine(prevLine)) return null;
  const prev = prevLine.trimEnd();
  if (/[.!?:;]$/.test(prev)) return null;
  if (/^\d+\.\s+\p{Lu}/u.test(itemText)) return null;
  // Numeric range wrapped across a line break: "138-\n\n- 241." -> "138-241."
  if (/\d-$/.test(prev) && /^\d/.test(itemText)) return "range";
  // Strictly require an open mathematical/punctuation operator (`<`, `>`, `=`, `+`, `(`, `[`, `,`, `-`, `–`)
  // — excluding em dashes (`—`) — so real single-item lists following ordinary prose clauses stay untouched.
  if (!/[<>=+(,[–-]$/.test(prev)) return null;
  if (/^(?:\d|\p{Ll}|[,;)\]])/u.test(itemText)) return "space";
  return null;
}

interface CrossPageBlockState {
  fenceChar: string;
  fenceLen: number;
  inDollarMath: boolean;
  inBracketMath: boolean;
  latexEnv: string | null;
  tableDepth: number;
}

function freshBlockState(): CrossPageBlockState {
  return { fenceChar: "", fenceLen: 0, inDollarMath: false, inBracketMath: false, latexEnv: null, tableDepth: 0 };
}

function advanceBlockState(line: string, state: CrossPageBlockState): boolean {
  if (state.fenceChar) {
    // CommonMark: a closing fence uses only one fence character (` or ~), indented at most 3 spaces (no tabs).
    const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (closeMatch && closeMatch[1]![0] === state.fenceChar && closeMatch[1]!.length >= state.fenceLen) {
      state.fenceChar = "";
      state.fenceLen = 0;
    }
    return true;
  }
  if (state.inDollarMath) {
    if (line.includes("$$")) state.inDollarMath = false;
    return true;
  }
  if (state.inBracketMath) {
    if (line.includes("\\]")) state.inBracketMath = false;
    return true;
  }
  if (state.latexEnv) {
    if (line.includes(`\\end{${state.latexEnv}}`)) state.latexEnv = null;
    return true;
  }
  const fence = FENCE_OPEN.exec(line);
  if (fence) {
    const marker = fence[1]!;
    const rest = line.slice(fence[0].length);
    if (!(marker[0] === "`" && rest.includes("`"))) {
      state.fenceChar = marker[0]!;
      state.fenceLen = marker.length;
      return true;
    }
  }
  const trimmed = line.trim();
  if (trimmed.startsWith("$$")) {
    if (!trimmed.slice(2).includes("$$")) state.inDollarMath = true;
    return true;
  }
  if (trimmed.startsWith("\\[")) {
    if (!trimmed.slice(2).includes("\\]")) state.inBracketMath = true;
    return true;
  }
  const env = LATEX_ENV_OPEN.exec(line);
  if (env) {
    if (!line.includes(`\\end{${env[1]!}}`)) state.latexEnv = env[1]!;
    return true;
  }
  const lower = line.toLowerCase();
  if (state.tableDepth > 0 || lower.includes("<table")) {
    let opens = 0;
    let closes = 0;
    for (let pos = lower.indexOf("<table"); pos !== -1; pos = lower.indexOf("<table", pos + 6)) {
      const next = lower.charCodeAt(pos + 6);
      if (pos + 6 === lower.length || next === 0x3e || next <= 0x20 || next === 0x2f) opens += 1;
    }
    for (let pos = lower.indexOf("</table>"); pos !== -1; pos = lower.indexOf("</table>", pos + 8)) closes += 1;
    if (state.tableDepth > 0 || opens > 0) {
      state.tableDepth = Math.max(0, state.tableDepth + opens - closes);
      return true;
    }
  }
  return false;
}

function pageHasRepairCandidate(page: string): boolean {
  return page.includes("#") || page.includes("- ") || page.includes("__________") ||
    page.includes("——————————") || page.includes("––––––––––") || page.includes("==========");
}

function advanceBlockStateForLargePage(page: string, blockState: CrossPageBlockState): void {
  let start = 0;
  const len = page.length;
  while (start < len) {
    let end = start;
    while (end < len) {
      const code = page.charCodeAt(end);
      if (code === 0x0a || code === 0x0d) break;
      end += 1;
    }
    if (end > start) advanceBlockState(page.slice(start, end), blockState);
    if (end < len && page.charCodeAt(end) === 0x0d && end + 1 < len && page.charCodeAt(end + 1) === 0x0a) {
      start = end + 2;
    } else {
      start = end + 1;
    }
  }
}

function repairPageWithState(page: string, blockState: CrossPageBlockState): string {
  if (!page || !/\S/.test(page)) return page;
  if (page.length > MAX_REPAIR_PAGE_CHARS) {
    // Still track cross-page code/math/table block state so a fence opened on a huge page protects the next page.
    advanceBlockStateForLargePage(page, blockState);
    return page;
  }
  const hasCandidate = pageHasRepairCandidate(page);
  const blockActive = Boolean(blockState.fenceChar || blockState.inDollarMath || blockState.inBracketMath || blockState.latexEnv || blockState.tableDepth > 0);
  const hasBlockMarker = page.includes("```") || page.includes("~~~") || page.includes("$$") || page.includes("\\[") || page.includes("\\begin{") || /<table/i.test(page);
  if (!hasCandidate && !blockActive && !hasBlockMarker) return page;

  const unified = page.includes("\r") ? page.replace(/\r\n?/g, "\n") : page;
  const lines = unified.split("\n");
  const protectedLine = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    if (advanceBlockState(lines[i]!, blockState)) protectedLine[i] = 1;
  }
  if (!hasCandidate) return page;

  let changed = false;

  // Pass 1: collapse long decorative underscore/dash/equals rules (preserving Setext heading underlines).
  const pass1: string[] = [];
  const pass1Protected = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!protectedLine[i] && line.length <= 400 && DECORATIVE_RULE.test(line)) {
      const prev = i > 0 ? lines[i - 1]! : "";
      const isSetext = SETEXT_UNDERLINE.test(line) && prev.trim().length > 0 && prev.trim().length <= 120 && !protectedLine[i - 1];
      if (!isSetext) {
        pass1.push("---");
        pass1Protected[i] = 0;
        changed = true;
        continue;
      }
    }
    pass1.push(line);
    pass1Protected[i] = protectedLine[i]!;
  }

  // Pass 2: bounded linear pass for split heading continuations and singleton mid-sentence bullets.
  const out: string[] = [];
  const nextNonBlankBounded = (from: number, maxSteps: number): number => {
    const limit = Math.min(pass1.length, from + maxSteps);
    for (let j = from; j < limit; j += 1) {
      if (pass1[j]!.trim()) return j;
    }
    return -1;
  };
  const prevNonBlankOutBounded = (maxSteps: number): number => {
    const floor = Math.max(0, out.length - maxSteps);
    for (let j = out.length - 1; j >= floor; j -= 1) {
      if (out[j]!.trim()) return j;
    }
    return -1;
  };

  // Incrementally track list-paragraph membership per output line (O(1) per line, survives blank lines before next bullet).
  const outIsList: boolean[] = [];
  let inListParagraph = false;

  for (let i = 0; i < pass1.length; i += 1) {
    const line = pass1[i]!;
    if (pass1Protected[i]) {
      out.push(line);
      outIsList.push(false);
      inListParagraph = false;
      continue;
    }

    const headA = parseAtxHeading(line);
    if (headA) {
      let mergedText = headA.text;
      let cursor = i;
      while (true) {
        const nextIdx = nextNonBlankBounded(cursor + 1, 2);
        if (nextIdx === -1 || pass1Protected[nextIdx]) break;
        const headB = parseAtxHeading(pass1[nextIdx]!);
        if (!headB || !shouldMergeSplitHeadings(headA.level, mergedText, headB.level, headB.text)) break;
        mergedText = `${mergedText} ${headB.text}`;
        cursor = nextIdx;
        changed = true;
      }
      out.push(cursor === i ? line : `${headA.level} ${mergedText}`);
      outIsList.push(false);
      inListParagraph = false;
      i = cursor;
      continue;
    }

    const bullet = line.length <= 400 ? SINGLE_DASH_BULLET.exec(line) : null;
    if (bullet) {
      const prevIdx = prevNonBlankOutBounded(2);
      const nextIdx = nextNonBlankBounded(i + 1, 6);
      const nextIsList = nextIdx !== -1 && LIST_ITEM_LINE.test(pass1[nextIdx]!);
      // Do not fold the final bullet of a multi-line or continuation-paragraph list item into its preceding text.
      const prevIndented = prevIdx !== -1 && /^(?: {2,}| *\t)/.test(out[prevIdx]!);
      if (prevIdx !== -1 && !nextIsList && !outIsList[prevIdx] && !prevIndented) {
        const mode = shouldRejoinMidSentenceBullet(out[prevIdx]!, bullet[1]!);
        if (mode) {
          out[prevIdx] = mode === "range"
            ? `${out[prevIdx]!.trimEnd()}${bullet[1]!}`
            : `${out[prevIdx]!.trimEnd()} ${bullet[1]!}`;
          out.length = prevIdx + 1;
          outIsList.length = prevIdx + 1;
          changed = true;
          continue;
        }
      }
    }

    out.push(line);
    if (!line.trim()) {
      outIsList.push(false);
      inListParagraph = false;
    } else if (LIST_ITEM_LINE.test(line)) {
      inListParagraph = true;
      outIsList.push(true);
    } else {
      outIsList.push(inListParagraph);
    }
  }

  return changed ? out.join("\n") : page;
}

/** Repair mechanical extraction artifacts on one page's Markdown while preserving all structured blocks. */
export function repairPageMarkdownArtifacts(page: string): string {
  return repairPageWithState(page, freshBlockState());
}

/** Apply {@link repairPageMarkdownArtifacts} page by page on form-feed-separated Markdown, preserving cross-page block state. */
export function repairExtractedMarkdownArtifacts(markdown: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!markdown || !markdownArtifactRepairEnabled(env) || !/\S/.test(markdown)) return markdown;
  const state = freshBlockState();
  const pages = markdown.split("\f");
  let changed = false;
  const repaired = pages.map((page) => {
    const next = repairPageWithState(page, state);
    if (next !== page) changed = true;
    return next;
  });
  return changed ? repaired.join("\f") : markdown;
}
