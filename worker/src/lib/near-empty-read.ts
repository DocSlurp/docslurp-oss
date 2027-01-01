import { agreementTokens, assessTextLayer, ocrLedgerPageText } from "@docslurp/shared";

/** An existing read of at least this many words is evidence of what the page holds; a read below it is short. */
export const NEAR_EMPTY_MIN_WORDS = 40;
/** A whole-page read holding less than this share of those words lost most of the page. */
export const NEAR_EMPTY_MIN_SHARE = 0.25;

/** Repeated noise is no evidence: the existing read holds at least this many different words. */
const NEAR_EMPTY_MIN_DISTINCT = 8;
/** The HTML a page read holds. Only these names are markup: `p < 0.05 and F > 3` and `a<b` are text. */
const MARKUP = /<\/?(?:table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|div|span|p|br|hr|figure|figcaption|img|sup|sub|ul|ol|li|strong|em|b|i|u|s|a|h[1-6])(?:\s[^<>]*)?\/?>/gi;

/** A page read without its markup, which is not text: an empty table holds none, and runs of tags look garbled. */
function plainText(text: string): string {
  return ocrLedgerPageText(text).replace(MARKUP, " ");
}

function readWords(text: string): string[] {
  return agreementTokens(plainText(text));
}

/** A read this short is checked against a second one before it stands: a cover page is this short, and so is a dropped page. */
export function isShortRead(text: string): boolean {
  return readWords(text).length < NEAR_EMPTY_MIN_WORDS;
}

/** Whether `read` lost most of the page another reader read as `existing`. */
export function dropsMostOfPage(existing: string, read: string): boolean {
  const words = readWords(existing);
  return words.length >= NEAR_EMPTY_MIN_WORDS && readWords(read).length < words.length * NEAR_EMPTY_MIN_SHARE
    && new Set(words).size >= NEAR_EMPTY_MIN_DISTINCT;
}

/**
 * Whether a model's whole-page transcription lost most of the page's readable text (its text layer, or its saved OCR).
 * Garbled text is no evidence of what the page holds: replacing it is why the page was read.
 */
export function transcriptionDropsPage(existing: string, read: string): boolean {
  return dropsMostOfPage(existing, read) && assessTextLayer(plainText(existing)).verdict !== "garbled";
}
