import type { DocumentArtifactEntry } from './document.js';

type ImageManifestPage = {
  pageNumber: number;
  filename: string;
  widthPoints: number | null;
  heightPoints: number | null;
  widthPx: number | null;
  heightPx: number | null;
};

export type ImageManifestRecord = {
  render?: {
    dpi?: number;
    sourceCoordinateSpace?: string;
    imageCoordinateSpace?: string;
    pages?: ImageManifestPage[];
  };
};

export type DocumentPreviewPage = {
  id: string; imageUrl: string; pageNumber: number | null; label: string;
  detail: string | null; widthPx: number | null; heightPx: number | null;
  /** The project's PII policy withholds this page: show a placeholder, never request its image. */
  withheld?: boolean;
  /** Why, when `withheld`: "Page 3 withheld: contains an email address." (categories only). Absent from older servers. */
  withheldReason?: string;
};

function isImageArtifact(artifact: DocumentArtifactEntry) {
  const lowered = artifact.slot.toLowerCase();
  return (
    artifact.url.endsWith('.png') ||
    artifact.url.endsWith('.jpg') ||
    artifact.url.endsWith('.jpeg') ||
    artifact.url.endsWith('.webp') ||
    /(?:page|p)[-_:\s]?\d{1,5}/i.test(lowered)
  );
}

/** The model's lossy page render (`<doc>:vision-page-N`): a reader-only fallback, never preferred over a published image. */
function isModelRenderSlot(slot: string) {
  return /(?:^|:)vision-page-\d{1,9}$/i.test(slot);
}

/**
 * Lower is preferred: the published lossless page image (`<doc>:page-N`), then any other page image, then the model's
 * render. Mirrors `pageImageSlotRank` in @docslurp/shared (the SDK has no dependencies).
 */
function previewSlotRank(slot: string) {
  if (/(?:^|:)page-\d{1,9}$/i.test(slot)) return 0;
  return isModelRenderSlot(slot) ? 2 : 1;
}

function inferArtifactPageNumber(artifact: DocumentArtifactEntry) {
  const candidates = [artifact.slot, artifact.uri, artifact.url].join(' ');
  const match =
    candidates.match(/(?:page|p)[-_:\s]?(\d{1,5})\.(?:png|jpg|jpeg|webp)/i) ??
    candidates.match(/(?:page|p)[-_:\s]?(\d{1,5})/i);

  if (!match) {
    return null;
  }

  const page = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(page) && page > 0 ? page : null;
}

export function buildDocumentPreviewPages(args: {
  artifacts: DocumentArtifactEntry[];
  documentId: string;
  manifest: ImageManifestRecord | null;
}): DocumentPreviewPage[] {
  const { artifacts, documentId, manifest } = args;
  const imageArtifacts = artifacts
    .filter(artifact => !/:raster-v\d+-/.test(artifact.slot))
    .filter((artifact) => artifact.slot.startsWith(`${documentId}:`) || /^(?:page|p)[-_:\s]?\d/i.test(artifact.slot))
    .filter((artifact) => isImageArtifact(artifact))
    .map((artifact) => ({
      artifact,
      pageNumber: inferArtifactPageNumber(artifact)
    }))
    .sort((left, right) => {
      if (left.pageNumber !== null && right.pageNumber !== null) {
        return left.pageNumber - right.pageNumber;
      }
      if (left.pageNumber !== null) {
        return -1;
      }
      if (right.pageNumber !== null) {
        return 1;
      }
      return left.artifact.slot.localeCompare(right.artifact.slot);
    });

  if (imageArtifacts.length === 0) {
    return [];
  }

  const manifestPages = manifest?.render?.pages ?? [];
  // One image per page, by the shared slot precedence (@docslurp/shared pageImageSlotRank): the published lossless page
  // image first, the model's lossy render (`vision-page-N`) only when no other image of that page exists.
  const pagesByNumber = new Map<number, (typeof imageArtifacts)[number]>();
  for (const entry of imageArtifacts) {
    if (entry.pageNumber === null) continue;
    const current = pagesByNumber.get(entry.pageNumber);
    if (!current || previewSlotRank(entry.artifact.slot) < previewSlotRank(current.artifact.slot)) pagesByNumber.set(entry.pageNumber, entry);
  }
  const usedUris = new Set<string>();
  const usedPages = new Set<number>();
  const previewPages: DocumentPreviewPage[] = [];
  // The manifest describes the published render: its dimensions never label the model's render.
  const describe = (artifact: DocumentArtifactEntry, manifestPage: ImageManifestPage | null) => {
    const model = isModelRenderSlot(artifact.slot);
    const sized = model ? null : manifestPage;
    return {
      detail:
        sized?.widthPx && sized.heightPx
          ? `${sized.widthPx}x${sized.heightPx}px`
          : !model && manifest?.render?.dpi
            ? `${manifest.render.dpi} DPI render`
            : 'Rendered page image',
      widthPx: sized?.widthPx ?? null,
      heightPx: sized?.heightPx ?? null
    };
  };

  for (const manifestPage of manifestPages) {
    const match = pagesByNumber.get(manifestPage.pageNumber);
    if (!match || usedUris.has(match.artifact.uri) || usedPages.has(manifestPage.pageNumber)) {
      continue;
    }

    usedUris.add(match.artifact.uri);
    usedPages.add(manifestPage.pageNumber);
    previewPages.push({
      id: `${match.artifact.uri}:${manifestPage.pageNumber}`,
      imageUrl: match.artifact.url,
      pageNumber: manifestPage.pageNumber,
      label: `Page ${manifestPage.pageNumber}`,
      ...describe(match.artifact, manifestPage)
    });
  }

  imageArtifacts.forEach(({ artifact, pageNumber }, index) => {
    if (usedUris.has(artifact.uri)) {
      return;
    }
    // A numbered page shows only its chosen image, once.
    if (pageNumber !== null && (usedPages.has(pageNumber) || pagesByNumber.get(pageNumber)?.artifact !== artifact)) {
      return;
    }

    const manifestPage = manifestPages.find((page) => page.pageNumber === pageNumber) ?? null;
    usedUris.add(artifact.uri);
    if (pageNumber !== null) usedPages.add(pageNumber);
    previewPages.push({
      id: artifact.uri,
      imageUrl: artifact.url,
      pageNumber,
      label: pageNumber ? `Page ${pageNumber}` : `Rendered page ${index + 1}`,
      ...describe(artifact, manifestPage)
    });
  });

  return previewPages;
}

