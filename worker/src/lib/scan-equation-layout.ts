/*
 * Equation evidence in the line layout of a recogniser's transcript of a scanned page.
 *
 * A line recogniser has no formula model: a displayed equation comes back as several short lines (a numerator, a bar, a
 * denominator, a limit), often with the operators lost or misread. This module counts the short lines that hold no prose
 * word and carry evidence of arithmetic between symbols:
 *
 * - an operator between two terms, one of them a variable (`a3 - x3`, `x + 1`);
 * - a relation with a product of variables beside it (`x = z dx`);
 * - notation ordinary text does not carry: a math glyph or Greek letter, a variable with an attached digit (what a
 *   subscript or exponent becomes: `x3`, `sin2`), or an applied function (`sin x`).
 *
 * A letter given a value (`S = 36`, `W = 12 kg`, `i = 0`), a lone letter beside a number (`A 1`, `1 A`), a relation
 * between two bare letters (`a = b`) and arithmetic on numbers alone (`12 x 4,500.00 = 54,000.00`) are none of these:
 * size charts, answer keys, manifests, legends and code listings are made of them.
 *
 * The module reads the transcript only (never the file's bytes), is linear in the text, and decides nothing by itself:
 * classify-route turns it into a candidate signal for the queued equation read, whose own admission, page cap and
 * corroboration checks still apply.
 */

/** Longest transcript scanned; a longer page is not judged. */
export const SCAN_EQUATION_MAX_CHARS = 64_000;
/** Lines longer than this are prose or a table row, never an equation fragment. Every per-line pattern runs within it. */
const MAX_FRAGMENT_LINE_CHARS = 80;

/** Fewest fragment lines (strong or weak) a page needs, and their least share of the page's lines. */
export const SCAN_EQUATION_MIN_FRAGMENT_LINES = 4;
export const SCAN_EQUATION_MIN_FRAGMENT_SHARE = 0.1;
/** Fewest lines with strong evidence, fewest of those holding a relation, and fewest carrying math notation. */
export const SCAN_EQUATION_MIN_STRONG_LINES = 3;
export const SCAN_EQUATION_MIN_RELATION_LINES = 2;
export const SCAN_EQUATION_MIN_NOTATION_LINES = 2;

const FUNCTION_WORDS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "log", "ln", "lim", "exp", "max", "min", "det", "mod", "arc", "sinh", "cosh", "tanh",
]);
// `二` is how a line recogniser commonly misreads a printed equals sign.
const RELATION = /[=≈≠≤≥<>∝≡二]/u;
// A word: three ASCII letters, or three Greek ones (Greek prose is not a run of variables).
const LETTER_RUN = /[A-Za-z]{3,}|[\u0370-\u03FF\u1F00-\u1FFF]{3,}/g;
// A letter of any other script (or an accented one) makes the line text, not symbols. `二` stays: see RELATION.
const OTHER_SCRIPT = /[^\P{L}A-Za-z\u0370-\u03FF二]/u;
const LONE_LETTER = /(?<![A-Za-z])[a-zA-Zα-ω](?![A-Za-z])/u;
// What a subscript or exponent becomes: a lower-case variable or a function name with one digit attached. Upper-case
// letters are left out, since `A4`, `Q3` and `R2` are paper sizes, quarters and part labels.
const ATTACHED_DIGIT = /(?<![A-Za-z0-9])(?:[a-zα-ω]|sin|cos|tan|cot|ln|log)[0-9](?![0-9A-Za-z])/u;
const APPLIED_FUNCTION = /(?<![A-Za-z])(?:sinh?|cosh?|tanh?|cot|csc|ln|lim|log)(?:\s*[-−^]?\s*\d)?\s*\(?\s*[a-zA-Zα-ω](?![A-Za-z])/u;
// Units keep their Greek (`kΩ`, `μF`): a Greek letter joined to an ASCII one is not a variable.
const MATH_GLYPH = /[√∫∑∏∂∇∞∈∉⊂⊆∩∪¹²³⁰-⁹₀-₉]|(?<![A-Za-z])(?:[α-λν-ωΓΔΘΛΞΠΣΦΨ]|[μΩ](?![A-Za-z]))|[A-Za-z]′/u;
const WEAK_ARITHMETIC = /[+\-−/^()]/;
const NUMBERS_ONLY = /^[\d\s.,$%/:()\-–]+$/;
// `12 x 4,500.00`: the letter is a multiplication sign between two numbers, not a variable.
const NUMERIC_TIMES = /(\d)\s*[xX]\s*(?=[\d(])/g;
// Slashed abbreviations and units that read like a quotient of two variables.
const SLASHED_ABBREVIATION = /(?<![A-Za-z])(?:n\/a|c\/o|w\/o|a\/c|i\/o|s\/n|p\/n|p\/o|b\/l|l\/c|y\/n|m\/s)(?![A-Za-z])/gi;
/**
 * A letter given a value: `S = 36`, `XL = 42`, `W = 12 kg`, `L = 40 ± 2 mm`, `D = 12 x 8 cm`, `x1 = 10`, `T < 40 °C`,
 * `v = 5 m/s`, `R2 = 10 kΩ ± 5%`, with an optional item number in front. `y = 2 x` reads the same as `L = 2 m`, so it is treated the same.
 */
const VALUE = String.raw`\d[\d.,]*(?:\s*[A-Za-zΩµμ%°"']{1,3}(?:\/[A-Za-z]{1,3})?\d?)?`;
const VALUE_ASSIGNMENT = new RegExp(
  String.raw`^(?:\(?\d{1,3}[.)]\s*)?[A-Za-z]{1,2}\d{0,2}\s*[=:≈≤≥<>二]\s*[-+−±]?\s*${VALUE}(?:\s*[±xX×+\-−/]\s*${VALUE})*[.,;]?$`, "u");
// Statement syntax no printed equation has: the line is code.
const CODE_SYNTAX = /==|!=|[+\-*/]=|\+\+|--|\(\)|^\/\//;
const BINARY_OPERATOR = /([A-Za-z0-9α-ωΑ-Ω)\]])(\s*)([+\-−×·÷/^±])(\s*)([A-Za-z0-9α-ωΑ-Ω(\[√])/gu;
// A product written as neighbours: a lone variable, then a term of one or two letters (`z dx`, `V I`, `m a`).
const JUXTAPOSED = /(?<![A-Za-z0-9])[A-Za-zα-ω]\s+[A-Za-zα-ω]{1,2}(?![A-Za-z])/u;
const STRUCTURED_LINE = /^[#<|!\-*>]/;
const AUTHORED_MATH = /\$\$|\\(?:frac|sqrt|begin)\b/;
const TABLE_OPEN = /<table\b/gi;
const TABLE_CLOSE = /<\/table>/gi;

function isProseToken(token: string): boolean {
  for (const run of token.match(LETTER_RUN) ?? []) {
    if (!FUNCTION_WORDS.has(run.toLowerCase())) return true;
  }
  return false;
}

const isDigit = (char: string) => char >= "0" && char <= "9";
const isUpper = (char: string) => char >= "A" && char <= "Z";
const isSymbolTerm = (char: string) => !isDigit(char) && !isUpper(char);

/**
 * Whether `line` (at most MAX_FRAGMENT_LINE_CHARS) holds an operator between two terms. The spacing must match on both
 * sides (`A+ 12` is a grade and a count), a number must not stand on both sides (`2026-12-31`), a `±` before a number is
 * a tolerance (`10 kΩ ± 5%`), and a hyphen or slash needs a lower-case variable or a bracket beside it (`A-1`, `N/A` and
 * `Y / N` are labels).
 */
function hasBinaryOperator(line: string): boolean {
  BINARY_OPERATOR.lastIndex = 0;
  for (let match = BINARY_OPERATOR.exec(line); match !== null; match = BINARY_OPERATOR.exec(line)) {
    const [, left, gapLeft, operator, gapRight, right] = match as unknown as [string, string, string, string, string, string];
    BINARY_OPERATOR.lastIndex = match.index + 1;
    if ((gapLeft === "") !== (gapRight === "")) continue;
    if (operator === "-" || operator === "/") {
      if (isSymbolTerm(left) || isSymbolTerm(right)) return true;
    } else if (!isDigit(right) || (operator !== "±" && !isDigit(left))) {
      return true;
    }
  }
  return false;
}

/** `text` with each closed `<table>…</table>` block blanked. One forward pass; an unclosed table ends the search. */
function withoutTables(text: string): string {
  const kept: string[] = [];
  let from = 0;
  for (;;) {
    TABLE_OPEN.lastIndex = from;
    const open = TABLE_OPEN.exec(text);
    if (!open) break;
    TABLE_CLOSE.lastIndex = open.index;
    const close = TABLE_CLOSE.exec(text);
    if (!close) break;
    kept.push(text.slice(from, open.index));
    from = close.index + close[0].length;
  }
  if (from === 0) return text;
  kept.push(text.slice(from));
  return kept.join(" ");
}

export interface ScanEquationLayout {
  /** Non-empty lines outside tables. */
  lines: number;
  /** Short lines with no prose word that hold a variable beside an operator, a bracket or a relation. */
  fragmentLines: number;
  /** Fragment lines with strong evidence: an operator between terms, a relation beside a product, or math notation. */
  strongLines: number;
  /** Strong lines that hold a relation, and lines of one word beside such an equation ("Let x3 = z2"). */
  relationLines: number;
  /** Strong lines with a math glyph, an attached digit, an applied function, or an operator expression and no relation. */
  notationLines: number;
}

/** Count the equation-fragment lines of a recogniser transcript. Null when the page is too long to judge. */
export function scanEquationLayout(text: string): ScanEquationLayout | null {
  if (text.length > SCAN_EQUATION_MAX_CHARS) return null;
  const layout: ScanEquationLayout = { lines: 0, fragmentLines: 0, strongLines: 0, relationLines: 0, notationLines: 0 };
  for (const raw of withoutTables(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    layout.lines += 1;
    if (STRUCTURED_LINE.test(line) || line.includes("|") || line.length > MAX_FRAGMENT_LINE_CHARS) continue;
    if (OTHER_SCRIPT.test(line) || NUMBERS_ONLY.test(line) || CODE_SYNTAX.test(line) || VALUE_ASSIGNMENT.test(line)) continue;
    const tokens = line.split(/\s+/);
    let prose = 0;
    for (const token of tokens) if (isProseToken(token)) prose += 1;
    if (prose > 1) continue;
    const symbols = line.replace(NUMERIC_TIMES, "$1*").replace(SLASHED_ABBREVIATION, " ");
    const attachedDigit = ATTACHED_DIGIT.test(symbols);
    const variable = attachedDigit || LONE_LETTER.test(symbols);
    const relation = RELATION.test(line);
    const operator = variable && hasBinaryOperator(symbols);
    const notation = attachedDigit || MATH_GLYPH.test(line) || APPLIED_FUNCTION.test(line);
    const strong = notation || operator || (relation && JUXTAPOSED.test(symbols));
    if (prose === 0) {
      if (!strong && !(variable && (relation || WEAK_ARITHMETIC.test(symbols)))) continue;
      layout.fragmentLines += 1;
      if (!strong) continue;
      layout.strongLines += 1;
      if (relation) layout.relationLines += 1;
      if (notation || !relation) layout.notationLines += 1;
    } else if (strong && relation && variable && tokens.length >= 4) {
      // An equation with one word beside it ("Let x3 = z2"): a relation line, not a fragment.
      layout.relationLines += 1;
    }
  }
  return layout;
}

/**
 * Whether a recogniser transcript is laid out like a page of displayed equations: enough fragment lines, a real share
 * of the page, several lines with strong evidence, repeated relations, and math notation on more than one line. Authored
 * math (the page already carries TeX) never qualifies.
 */
export function scanHasEquationLayout(text: string): boolean {
  if (!text || AUTHORED_MATH.test(text)) return false;
  const layout = scanEquationLayout(text);
  if (!layout || layout.lines < 4) return false;
  return layout.fragmentLines >= SCAN_EQUATION_MIN_FRAGMENT_LINES
    && layout.fragmentLines / layout.lines >= SCAN_EQUATION_MIN_FRAGMENT_SHARE
    && layout.strongLines >= SCAN_EQUATION_MIN_STRONG_LINES
    && layout.relationLines >= SCAN_EQUATION_MIN_RELATION_LINES
    && layout.notationLines >= SCAN_EQUATION_MIN_NOTATION_LINES;
}

/**
 * LaTeX math spans (`$$..$$`, `$..$`, `\[..\]`, `\(..\)`) in a delivered page, for counting only. One forward pass: each
 * closing delimiter is looked up from a cursor that only moves forward, so no input makes it re-scan the page.
 */
export function latexMathSpans(text: string): number {
  if (!text || text.length > SCAN_EQUATION_MAX_CHARS || (!text.includes("$") && !text.includes("\\"))) return 0;
  // First index of `needle` at or after `from`, remembered between calls (`from` never decreases per needle).
  const cursors = new Map<string, number>();
  const next = (needle: string, from: number): number => {
    const known = cursors.get(needle);
    if (known !== undefined && (known === -1 || known >= from)) return known;
    const found = text.indexOf(needle, from);
    cursors.set(needle, found);
    return found;
  };
  let count = 0;
  let at = 0;
  while (at < text.length) {
    const char = text[at]!;
    const after = text[at + 1];
    let end = -1;
    if (char === "$") {
      const close = next("$", at + (after === "$" ? 2 : 1));
      if (after === "$") {
        // `$$…$$`: up to 4,096 characters with no dollar sign.
        if (close > at + 2 && close - at - 2 <= 4096 && text[close + 1] === "$") end = close + 2;
      } else if (close > at + 1 && close - at - 1 <= 512 && after !== undefined && !/\s/.test(after) &&
          !/[\\\d$]/.test(text[at - 1] ?? "") && !/[\s\\]/.test(text[close - 1]!) && !/\d/.test(text[close + 1] ?? "")) {
        // `$…$` on one line: not a price (`$400`), not an escaped dollar, no space inside either delimiter.
        const newline = next("\n", at + 1);
        if (newline === -1 || newline > close) end = close + 1;
      }
    } else if (char === "\\" && after === "[") {
      const close = next("\\]", at + 3);
      if (close !== -1 && close - at - 2 <= 4096) end = close + 2;
    } else if (char === "\\" && after === "(") {
      const close = next("\\)", at + 3);
      const newline = close === -1 ? -1 : next("\n", at + 2);
      if (close !== -1 && close - at - 2 <= 2048 && (newline === -1 || newline > close)) end = close + 2;
    }
    if (end === -1) {
      at += 1;
    } else {
      count += 1;
      at = end;
    }
  }
  return count;
}
