const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');

test('index.html links every stylesheet once, and no file that is missing', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/<link rel="stylesheet" href="([^":]+)">/g)].map((m) => m[1]);
  const present = fs.readdirSync(PUBLIC, { recursive: true }).filter((file) => file.endsWith('.css'));

  assert.deepStrictEqual(linked.toSorted(), present.toSorted());
});

test('each stylesheet is under 1,000 lines', () => {
  const files = fs.readdirSync(PUBLIC, { recursive: true }).filter((file) => file.endsWith('.css'));

  for (const file of files) {
    const lines = fs.readFileSync(path.join(PUBLIC, file), 'utf8').split('\n').length;
    assert.ok(lines < 1000, `${file} has ${lines} lines`);
  }
});
