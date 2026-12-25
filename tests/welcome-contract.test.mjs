import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('welcome has one genuine keyboard-accessible route to the existing local compositor', () => {
  const entrance = html.match(/<a\b[^>]*href="#studio"[^>]*>\s*Start Creating\b/g) || [];
  assert.equal(entrance.length, 1);
  assert.match(html, /<div\b[^>]*id="studio"[^>]*tabindex="-1"[^>]*>/);
  assert.equal((html.match(/id="studio"/g) || []).length, 1);
  const editor = html.slice(html.indexOf('id="studio"'));
  for (const id of ['source', 'title', 'subtitle', 'format', 'render', 'download', 'download-receipt', 'canvas']) {
    assert.ok(editor.includes('id="' + id + '"'), 'existing editor control: ' + id);
  }
  assert.match(html, /Local studio · no account required for this editor/);
  assert.doesNotMatch(html, /<form\b|type="password"|Continue with (Google|Apple)/i);
});
