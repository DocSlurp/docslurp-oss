/**
 * Page furniture removal for page transcriptions read with PAGE_TABLE_GRID_FURNITURE_VISION_PROMPT, which asks the model to
 * wrap the running header, the running footer and a printed page number in <page_header>, <page_footer> and <page_number>.
 * The wrapped text is dropped from the page's Markdown, as top document parsers drop it: furniture repeats on every page,
 * splits sentences and tables that run across pages, and adds noise to search. A page whose whole text is furniture keeps
 * it, unwrapped, so a read never becomes empty. A tag without its closing tag is removed and its text kept.
 */

const FURNITURE_BLOCK = /<(page_header|page_footer|page_number)>[\s\S]*?<\/\1>[ \t]*(?:\r?\n)?/gi;
const FURNITURE_TAG = /<\/?(?:page_header|page_footer|page_number)>/gi;

export function stripPageFurniture(text: string): string {
  if (!/<\/?page_(?:header|footer|number)>/i.test(text)) return text;
  const stripped = text.replace(FURNITURE_BLOCK, "").replace(FURNITURE_TAG, "");
  const out = stripped.trim() ? stripped : text.replace(FURNITURE_TAG, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}
