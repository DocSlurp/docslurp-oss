import { agreementTokens, assessTextLayer, ocrLedgerPageText } from "@docslurp/shared";

/** An existing read of at least this many words is evidence of what the page holds; a read below it is short. */
export const NEAR_EMPTY_MIN_WORDS = 40;
/** A whole-page read holding less than this share of those words lost most of the page. */
export const NEAR_EMPTY_MIN_SHARE = 0.25;

/** Words of a page read. Markup is not text: an empty table holds none. `[^<>]` keeps the tag scan linear. */
function readWords(text: string): number {
  return agreementTokens(ocrLedgerPageText(text).replace(/<[^<>]*>/g, " ")).length;
}

/** A read this short is checked against a second one before it stands: a cover page is this short, and so is a dropped page. */
export function isShortRead(text: string): boolean {
  return readWords(text) < NEAR_EMPTY_MIN_WORDS;
}

/** Whether `read` lost most of the page another reader read as `existing`. */
export function dropsMostOfPage(existing: string, read: string): boolean {
  const words = readWords(existing);
  return words >= NEAR_EMPTY_MIN_WORDS && readWords(read) < words * NEAR_EMPTY_MIN_SHARE;
}

/**
 * Whether a model's whole-page transcription lost most of the page's readable text. A garbled text layer is no evidence of
 * what the page holds: replacing it is why the page was read.
 */
export function transcriptionDropsPage(existing: string, read: string): boolean {
  return dropsMostOfPage(existing, read) && assessTextLayer(existing).verdict !== "garbled";
}
