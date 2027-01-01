import { dropsMostOfPage, isShortRead } from "../lib/near-empty-read.js";
import { READER_GUARD_MIN_CONFIDENCE } from "./page-reader.js";
import type { OcrDocumentPage } from "./read-document.js";

/**
 * The scan reader's pages, apart from the short ones the OCR engine reads too before either read stands. A replayed hosted
 * read already had an OCR read behind it: it is not checked again.
 */
export function splitShortReads<P extends OcrDocumentPage>(pages: readonly P[]): { full: P[]; short: Map<number, P> } {
  const full: P[] = [];
  const short = new Map<number, P>();
  for (const page of pages) {
    if (page.reader.startsWith("page-reader:") && isShortRead(page.text)) short.set(page.pageNumber, page);
    else full.push(page);
  }
  return { full, short };
}

/**
 * The read each page keeps once the OCR engine has read the short ones: the reader's, unless the engine confidently read a
 * page of text the reader dropped. A short page the engine did not read keeps the reader's text.
 */
export function settleShortReads<P extends OcrDocumentPage>(short: ReadonlyMap<number, P>, ocrPages: readonly P[], logTag: string): P[] {
  const settled: P[] = [];
  const seen = new Set<number>();
  for (const page of ocrPages) {
    seen.add(page.pageNumber);
    const first = short.get(page.pageNumber);
    // A second reader's text carries no recogniser confidence; a recogniser's read without one is not trusted.
    const reread = first && /^(?:page-reader|escalated):/.test(page.reader);
    const dropped = first && (page.confidence ?? (reread ? 1 : 0)) >= READER_GUARD_MIN_CONFIDENCE && dropsMostOfPage(page.text, first.text);
    if (dropped) console.warn(`${logTag} page=${page.pageNumber} kept=ocr reason=near-empty-reader-read`);
    settled.push(first && !dropped ? first : page);
  }
  for (const [pageNumber, page] of short) if (!seen.has(pageNumber)) settled.push(page);
  return settled;
}
