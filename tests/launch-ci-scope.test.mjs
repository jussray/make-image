import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('studio CI runs when launch claims or routing config change', () => {
  const source = readFileSync(new URL('../.github/workflows/demo-checks.yml', import.meta.url), 'utf8');
  for (const event of ['push', 'pull_request']) {
    const lines = source.split('\n');
    const start = lines.indexOf('  ' + event + ':');
    assert.ok(start >= 0, event + ' event is declared');
    const section = [];
    for (let i = start + 1; i < lines.length && (lines[i] === '' || /^    /.test(lines[i])); i++) {
      section.push(lines[i]);
    }
    for (const path of ['LAUNCH-TRUTH.md', 'README.md', 'wrangler.jsonc']) {
      assert.ok(section.includes("      - '" + path + "'"), event + ' includes ' + path);
    }
  }
});
