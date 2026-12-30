const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let series;
before(async () => { series = await import('../public/model-series.mjs'); });

function colorsFor(ids) {
  const names = [...new Set(ids.map(series.displayModel))];
  return series.buildModelColors(series.buildModelOrder(names));
}

const IDS = [
  'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2',
  'claude-opus-4-5-20251101', 'claude-opus-4-6', 'claude-opus-4-8',
  'claude-opus-5', 'claude-opus-5-5', 'claude-opus-5-6',
  'claude-sonnet-4-5-20250929', 'claude-sonnet-4-6', 'claude-sonnet-5',
  'claude-sonnet-5-5', 'claude-sonnet-5-6',
  'claude-haiku-4-5-20251001', 'claude-haiku-5-5',
  'some-unclassified-model',
];

test('every model series gets its own color', () => {
  const colors = colorsFor(IDS);
  assert.equal(Object.keys(colors).length, IDS.length);
  assert.equal(new Set(Object.values(colors)).size, IDS.length);
});

test('colors depend on the models shown, not the order they arrive in', () => {
  assert.deepEqual(colorsFor(IDS.toReversed()), colorsFor(IDS));
});

test('models outside the known families are grouped as Other, not dropped', () => {
  assert.equal(series.displayModel('some-unclassified-model'), 'Other');
  assert.equal(series.displayModel('claude-opus-4-5-20251101'), 'Opus 4.5');
});
