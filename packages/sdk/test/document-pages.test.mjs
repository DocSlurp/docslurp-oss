import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDocumentPreviewPages } from '../dist/index.js';

test('maps rendered pages with physical page numbers, signed URLs and manifest dimensions', () => {
  const pages = buildDocumentPreviewPages({ documentId: 'doc', artifacts: [
    { slot: 'doc:page-7', uri: 's3://bucket/page-7.png', url: 'https://test/page-7.png?signature=abc' },
    { slot: 'doc:page-2', uri: 's3://bucket/page-2.png', url: 'https://test/page-2.png' },
    { slot: 'other:page-1', uri: 's3://bucket/page-1.png', url: '/unrelated.png' },
    { slot: 'doc:markdown', uri: 's3://bucket/text.md', url: '/text.md' },
  ], manifest: { render: { pages: [{ pageNumber: 7, widthPx: 700, heightPx: 900 }] } } });
  assert.deepEqual(pages.map(page => page.pageNumber), [7, 2]);
  assert.equal(pages[0].widthPx, 700);
  assert.equal(pages[0].imageUrl, 'https://test/page-7.png?signature=abc');
});

test('keeps an unknown image page number unknown and deduplicates image URIs', () => {
  const pages = buildDocumentPreviewPages({ documentId: 'doc', artifacts: [
    { slot: 'doc:image', uri: 's3://bucket/photo.png', url: '/photo.png' },
    { slot: 'doc:image-copy', uri: 's3://bucket/photo.png', url: '/photo.png' },
  ], manifest: null });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].pageNumber, null);
});

test('keeps quality cache identities out of page enumeration', () => {
  const pages = buildDocumentPreviewPages({ documentId: 'doc', artifacts: [
    { slot: 'doc:page-3', uri: 's3://bucket/v2-200dpi/page-3.png', url: '/reader.png' },
    { slot: 'doc:raster-v2-reader-page-3', uri: 's3://bucket/v2-200dpi/page-3.png', url: '/reader-copy.png' },
    { slot: 'doc:raster-v3-reader-120dpi-page-3', uri: 's3://bucket/v3-120dpi/page-3.png', url: '/v3-reader-copy.png' },
    { slot: 'doc:raster-v3-export-250dpi-page-3', uri: 's3://bucket/v3-250dpi/page-3.png', url: '/v3-export.png' },
    { slot: 'doc:raster-v2-export-page-3', uri: 's3://bucket/v2-300dpi/page-3.png', url: '/export.png' },
  ], manifest: null });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].pageNumber, 3);
  assert.equal(pages[0].imageUrl, '/reader.png');
});

test('shows one image per page: the published page image before the model render, in either order', () => {
  const published = { slot: 'doc:page-7', uri: 's3://bucket/v2-150dpi/page-7.png', url: '/page-7.png' };
  const model = { slot: 'doc:vision-page-7', uri: 's3://bucket/v3-target2048-jpeg85/page-7.jpg', url: '/vision-7.jpg' };
  const manifest = { render: { dpi: 150, pages: [{ pageNumber: 7, widthPx: 1275, heightPx: 1650 }] } };
  for (const artifacts of [[published, model], [model, published]]) {
    const pages = buildDocumentPreviewPages({ documentId: 'doc', artifacts, manifest });
    assert.equal(pages.length, 1);
    assert.equal(pages[0].imageUrl, '/page-7.png');
    assert.equal(pages[0].widthPx, 1275);
  }
});

test('falls back to the model render alone, without the published manifest dimensions', () => {
  const pages = buildDocumentPreviewPages({ documentId: 'doc', artifacts: [
    { slot: 'doc:vision-page-4', uri: 's3://bucket/v3-target2048-jpeg85/page-4.jpg', url: '/vision-4.jpg' },
    { slot: 'doc:page-5', uri: 's3://bucket/v2-150dpi/page-5.png', url: '/page-5.png' },
  ], manifest: { render: { dpi: 150, pages: [{ pageNumber: 4, widthPx: 1275, heightPx: 1650 }, { pageNumber: 5, widthPx: 1275, heightPx: 1650 }] } } });
  assert.deepEqual(pages.map(page => [page.pageNumber, page.imageUrl]), [[4, '/vision-4.jpg'], [5, '/page-5.png']]);
  assert.equal(pages[0].widthPx, null);
  assert.equal(pages[0].heightPx, null);
  assert.equal(pages[0].detail, 'Rendered page image');
  assert.equal(pages[1].widthPx, 1275);
});
