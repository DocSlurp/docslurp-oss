import assert from 'node:assert/strict';
import test from 'node:test';
import { textFirstMarkdown } from '../dist/index.js';

test('requires aligned, legible layers with sufficient multiset agreement', () => {
  const text = 'annual costs '.repeat(10);
  const rich = text + ' chart';
  assert.equal(textFirstMarkdown(rich+'\fscan', 'pdf', text+'\f'), text+'\fscan');
  for (const native of ['annual ', text+'\f', text+'\ufffd', 'costs '.repeat(20)]) {
    assert.equal(textFirstMarkdown(rich, 'pdf', native), rich);
  }
  for (const page of [rich+' $$x$$', rich+'\n```mermaid\nchart\n```']) {
    assert.equal(textFirstMarkdown(page, 'pdf', text), page);
  }
});

test('only separates explicitly estimated grids and generated Office context', () => {
  const table = '|date|value|\n|---|---|\n|May|≈3|\n|June|approximately 4|\n';
  assert.equal(textFirstMarkdown('before\n'+table+'after', 'pdf'), 'before\nafter');
  const exact = table.replace('≈', '');
  assert.equal(textFirstMarkdown(exact, 'pdf'), exact);
  const note = 'Text\n## Office source context\n\nSource-authored metadata and structural context; links were not fetched, charts were not rendered, and formulas were not recalculated.';
  assert.equal(textFirstMarkdown(note, 'docx'), 'Text\n');
  assert.equal(textFirstMarkdown(note, 'html'), note);
  assert.equal(textFirstMarkdown('Chart (Approximate values: 1:2 2:4 3:6)', 'pdf'), 'Chart ');
});
