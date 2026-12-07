/**
 * Page furniture removal for page transcriptions read with PAGE_TABLE_GRID_FURNITURE_VISION_PROMPT, which asks the model to
 * wrap the running header, the running footer and a printed page number in <page_header>, <page_footer> and <page_number>.
 * The wrapped text is dropped from the page's Markdown, as top document parsers drop it: furniture repeats on every page,
 * splits sentences and tables that run across pages, and adds noise to search.
 *
 * Runs on every model's page transcription (postProcessVisionText), not only GLM's: a fallback model sent GLM's prompt
 * tags the same way. Safe on untagged text (unchanged). Bounded: a tagged span is at most MAX_SPAN characters and never
 * crosses another furniture tag, so a malformed or unclosed tag cannot swallow the page body, and the scan stays linear.
 * Fenced code is left as written. A tag that sits on its own line takes its line with it; an inline tag leaves the line.
 * A page whose whole text is furniture keeps it, unwrapped, so a read never becomes empty. Stray tags (unclosed, self-
 * closing, with attributes, or spelled with a hyphen) are removed and their text kept.
 */

const NAME = String.raw`page[_-](?:header|footer|number)`;
const MAX_SPAN = 600;
const SPAN = String.raw`<(${NAME})(?:\s[^<>]{0,80})?>((?:(?!<\/?page[_-])[^]){0,${MAX_SPAN}}?)<\/\1\s*>`;
const LINE_SPAN = new RegExp(String.raw`^[ \t]*${SPAN}[ \t]*(?:\r?\n|$)`, "gim");
// Starts only at the first blank of a run, so a long run of spaces before a tag stays linear.
const INLINE_SPAN = new RegExp(String.raw`(?<![ \t])[ \t]*${SPAN}`, "gi");
const STRAY_TAG = new RegExp(String.raw`<\/?${NAME}(?:\s[^<>]{0,80})?\s*\/?>`, "gi");
const ANY_TAG = new RegExp(String.raw`<\/?${NAME}`, "i");
const FENCE = /^(?:```|~~~)/;

export function stripPageFurniture(text: string): string {
  if (!ANY_TAG.test(text)) return text;
  const stripped = outsideFences(text, (part) => part.replace(LINE_SPAN, "").replace(INLINE_SPAN, "").replace(STRAY_TAG, "").replace(/\n{3,}/g, "\n\n"));
  if (stripped.trim()) return stripped.trim();
  return outsideFences(text, (part) => part.replace(STRAY_TAG, "")).trim();
}

/** Applies `fn` to the text outside fenced code blocks (``` or ~~~ lines), keeping the fences and their contents. */
function outsideFences(text: string, fn: (part: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let buffer: string[] = [];
  let fenced = false;
  const flush = () => { if (buffer.length) out.push(fn(buffer.join("\n"))); buffer = []; };
  for (const line of lines) {
    if (FENCE.test(line.trimStart())) {
      if (!fenced) flush();
      fenced = !fenced;
      out.push(line);
      continue;
    }
    if (fenced) out.push(line); else buffer.push(line);
  }
  flush();
  return out.join("\n");
}
