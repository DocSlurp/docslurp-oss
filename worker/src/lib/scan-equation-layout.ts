/*
 * Equation evidence in the line layout of a recogniser's transcript of a scanned page.
 *
 * A line recogniser has no formula model: a displayed equation comes back as several short lines (a numerator, a bar, a
 * denominator, a limit), often with the operators lost or misread. The symbols are therefore a weak clue, but the layout
 * is not: a run of short lines that hold no prose word, only single-letter variables, digits, function names and whatever
 * operators survived. This module counts those lines. It reads the transcript only (never the file's bytes), is linear in
 * the text, and decides nothing by itself: classify-route turns it into a candidate signal for the queued equation read,
 * whose own admission, page cap and corroboration checks still apply.
 */

/** Longest transcript scanned; a longer page is not judged. */
export const SCAN_EQUATION_MAX_CHARS = 64_000;
/** Lines longer than this are prose or a table row, never an equation fragment. */
const MAX_FRAGMENT_LINE_CHARS = 80;

/** Fragment lines a page needs, their least share of the page's lines, and the fewest lines holding a relation. */
export const SCAN_EQUATION_MIN_FRAGMENT_LINES = 4;
export const SCAN_EQUATION_MIN_FRAGMENT_SHARE = 0.1;
export const SCAN_EQUATION_MIN_RELATION_LINES = 2;

const FUNCTION_WORDS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "log", "ln", "lim", "exp", "max", "min", "det", "mod", "arc", "sinh", "cosh", "tanh",
]);
// `二` is how a line recogniser commonly misreads a printed equals sign.
const RELATION = /[=≈≠≤≥<>∝≡二]/u;
const STRONG_GLYPH = /[√∫∑∏∂∇∞±∓≤≥≠≈≡∝∈∉⊂⊆∩∪²³⁰-⁹₀-₉′θαβγδεζηλμνξπρστφχψωΔΣΩΦΨΓΛ·×÷−二]/u;
const LETTER_RUN = /[A-Za-z]{3,}/g;
const LONE_LETTER = /(?<![A-Za-z])[a-zA-Zα-ω](?![A-Za-z])/u;
const ARITHMETIC = /[+\-/^()\d]/;
const NUMBERS_ONLY = /^[\d\s.,$%/:()\-–]+$/;
const TABLE_BLOCK = /<table\b[\s\S]*?<\/table>/gi;
const STRUCTURED_LINE = /^[#<|!\-*>]/;
const AUTHORED_MATH = /\$\$|\\(?:frac|sqrt|begin)\b/;

function isProseToken(token: string): boolean {
  for (const run of token.match(LETTER_RUN) ?? []) {
    if (!FUNCTION_WORDS.has(run.toLowerCase())) return true;
  }
  return false;
}

export interface ScanEquationLayout {
  /** Non-empty lines outside tables. */
  lines: number;
  /** Short lines with no prose word that hold a variable, an operator or a math glyph. */
  fragmentLines: number;
  /** Lines that hold a relation between such terms. */
  relationLines: number;
}

/** Count the equation-fragment lines of a recogniser transcript. Null when the page is too long to judge. */
export function scanEquationLayout(text: string): ScanEquationLayout | null {
  if (text.length > SCAN_EQUATION_MAX_CHARS) return null;
  const layout: ScanEquationLayout = { lines: 0, fragmentLines: 0, relationLines: 0 };
  for (const raw of text.replace(TABLE_BLOCK, " ").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    layout.lines += 1;
    if (STRUCTURED_LINE.test(line) || line.includes("|") || line.length > MAX_FRAGMENT_LINE_CHARS) continue;
    const tokens = line.split(/\s+/);
    let prose = 0;
    for (const token of tokens) if (isProseToken(token)) prose += 1;
    const variable = LONE_LETTER.test(line);
    const strong = STRONG_GLYPH.test(line);
    const relation = RELATION.test(line);
    if (prose === 0 && (strong || (variable && (relation || ARITHMETIC.test(line)))) && !NUMBERS_ONLY.test(line)) {
      layout.fragmentLines += 1;
      if (relation) layout.relationLines += 1;
    } else if (prose <= 1 && relation && variable && tokens.length >= 3 && tokens.length - prose >= 3 * Math.max(1, prose)) {
      // An equation with one word beside it ("Let x = z 2"): a relation line, not a fragment.
      layout.relationLines += 1;
    }
  }
  return layout;
}

/**
 * Whether a recogniser transcript is laid out like a page of displayed equations: enough fragment lines, a real share
 * of the page, and repeated relations. Authored math (the page already carries TeX) never qualifies.
 */
export function scanHasEquationLayout(text: string): boolean {
  if (!text || AUTHORED_MATH.test(text)) return false;
  const layout = scanEquationLayout(text);
  if (!layout || layout.lines < 4) return false;
  return layout.fragmentLines >= SCAN_EQUATION_MIN_FRAGMENT_LINES
    && layout.fragmentLines / layout.lines >= SCAN_EQUATION_MIN_FRAGMENT_SHARE
    && layout.relationLines >= SCAN_EQUATION_MIN_RELATION_LINES;
}

const LATEX_SPAN = /\$\$[^$]{1,4096}\$\$|(?<![\\\d$])\$(?![\s$])[^$\n]{1,512}(?<![\s\\])\$(?!\d)|\\\[[\s\S]{1,4096}?\\\]|\\\([^\n]{1,2048}?\\\)/g;

/** LaTeX math spans (`$$..$$`, `$..$`, `\[..\]`, `\(..\)`) in a delivered page, for counting only. Bounded, linear. */
export function latexMathSpans(text: string): number {
  if (!text || text.length > SCAN_EQUATION_MAX_CHARS || (!text.includes("$") && !text.includes("\\"))) return 0;
  return text.match(LATEX_SPAN)?.length ?? 0;
}
