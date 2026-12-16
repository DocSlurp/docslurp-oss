import { wordTokens } from "./parser-policy.js";

export const MAX_SCAN_OCR_COMPARE_CHARS = 16_384;
export const MAX_SCAN_OCR_COMPARE_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const MIN_PROSE_TOKENS = 100;
const MIN_WORD_AGREEMENT = 0.5;
const MIN_ADJACENT_WORD_AGREEMENT = 0.5;
// Compare prose transcriptions. Tables and equations can legitimately change many adjacent words.
const STRUCTURED_MARKDOWN = /<table\b|<math\b|\$\$|\$[^\s$][^\n$]*\$|\\(?:\[|\()|\|[ \t]*:?-{3,}:?[ \t]*\|/i;

function counts(words: string[], adjacent: boolean): Map<string, number> {
  const result = new Map<string, number>();
  for (let i = adjacent ? 1 : 0; i < words.length; i++) {
    const key = adjacent ? `${words[i - 1]} ${words[i]}` : words[i]!;
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
}

function agreement(ocr: string[], vision: string[], adjacent: boolean): number {
  const right = counts(vision, adjacent);
  let matched = 0;
  for (const [key, count] of counts(ocr, adjacent)) matched += Math.min(count, right.get(key) ?? 0);
  return (2 * matched) / (ocr.length + vision.length - (adjacent ? 2 : 0));
}

/**
 * An optional whole-page read can reuse many of the OCR's words and still rewrite the prose.
 * Compare adjacent pairs without requiring the same reading order, so reordering columns or
 * paragraphs still agrees. Short, unrelated and structured transcriptions have other checks.
 */
export function disagreesWithScanOcr(ocr: string, vision: string): boolean {
  if (ocr.length > MAX_SCAN_OCR_COMPARE_CHARS || vision.length > MAX_SCAN_OCR_COMPARE_CHARS) return false;
  if (STRUCTURED_MARKDOWN.test(ocr) || STRUCTURED_MARKDOWN.test(vision)) return false;
  const original = wordTokens(ocr);
  const candidate = wordTokens(vision);
  return original.length >= MIN_PROSE_TOKENS && candidate.length >= MIN_PROSE_TOKENS &&
    agreement(original, candidate, false) >= MIN_WORD_AGREEMENT &&
    agreement(original, candidate, true) < MIN_ADJACENT_WORD_AGREEMENT;
}
