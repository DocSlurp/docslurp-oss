/**
 * `doppler-md` is the product's PDF converter (Doppler's `pdftomarkdown`) and the default: a benchmark of DocSlurp must
 * measure what DocSlurp stores. `hybrid` runs the local default extractor order (Doppler first) through the parser
 * policy. The rest are comparison arms; `pdftotext` is stock Poppler text and is never the DocSlurp arm.
 */
export const DEFAULT_PARSEBENCH_EXTRACTOR = "doppler-md";

export const parseBenchDocSlurpExtractors = [
  "doppler-md",
  "hybrid",
  "native-pdf-text",
  "native-pdf-markdown",
  "pdftotext",
  "unpdf",
  "docling",
] as const;

export type ParseBenchDocSlurpExtractor =
  (typeof parseBenchDocSlurpExtractors)[number];
