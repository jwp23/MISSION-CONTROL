const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');

// Later rules win ties, so this order is part of how the page looks
const CASCADE = [
  'base',
  'top-bar',
  'mirror-warning',
  'sidebar',
  'content-area',
  'session-table',
  'session-row-cells',
  'charts',
  'rollup',
  'bottom-bar',
  'snackbar',
  'loading-and-empty-states',
  'scrollbar',
].map((name) => `styles/${name}.css`);

test('index.html links the stylesheets in cascade order', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/<link rel="stylesheet" href="([^":]+)">/g)].map((m) => m[1]);

  assert.deepStrictEqual(linked, CASCADE);
});

test('every stylesheet in public/ is in the cascade', () => {
  const present = fs.readdirSync(PUBLIC, { recursive: true }).filter((file) => file.endsWith('.css'));

  assert.deepStrictEqual(present.toSorted(), CASCADE.toSorted());
});

test('each stylesheet is under 1,000 lines', () => {
  const files = fs.readdirSync(PUBLIC, { recursive: true }).filter((file) => file.endsWith('.css'));

  for (const file of files) {
    const lines = fs.readFileSync(path.join(PUBLIC, file), 'utf8').split('\n').length;
    assert.ok(lines < 1000, `${file} has ${lines} lines`);
  }
});
