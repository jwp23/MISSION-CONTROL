const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let series;
before(async () => { series = await import('../public/model-series.mjs'); });

function colorsFor(ids) {
  const names = [...new Set(ids.map(series.shortModel))];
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

test('models outside the known families are drawn as Other, not dropped', () => {
  const split = series.splitModels([{ date: '2026-12-01', models: { 'some-unclassified-model': 3, 'claude-opus-4-5-20251101': 4 } }]);
  assert.deepEqual(split.days[0].tokens, { Other: 3, 'Opus 4.5': 4 });
});

// One day of usage, keyed by raw model id.
const day = (date, models) => ({ date, models });

// Eight classified models, biggest first.
const EIGHT = {
  'claude-opus-5-6': 800, 'claude-sonnet-5-6': 700, 'claude-fable-5-2': 600,
  'claude-haiku-5-5': 500, 'claude-opus-5-5': 400, 'claude-sonnet-5-5': 300,
  'claude-opus-4-8': 200, 'claude-haiku-4-5-20251001': 100,
};

test('only the six models with the most tokens get a band; the rest share Other', () => {
  const split = series.splitModels([day('2026-12-01', EIGHT)]);
  assert.deepEqual(split.order, ['Fable 5.2', 'Opus 5.6', 'Opus 5.5', 'Sonnet 5.6', 'Sonnet 5.5', 'Haiku 5.5', 'Other']);
  assert.equal(split.days[0].tokens.Other, 300);
  assert.equal(split.otherCount, 2);
});

test('every model is listed with its tokens and share, biggest first', () => {
  const split = series.splitModels([day('2026-12-01', EIGHT)]);
  assert.deepEqual(split.models.map(m => m.tokens), [800, 700, 600, 500, 400, 300, 200, 100]);
  assert.equal(split.models.at(-1).name, 'Haiku 4.5');
  assert.equal(split.models.at(-1).color, split.colors.Other);
  assert.equal(split.models[0].color, split.colors['Opus 5.6']);
  assert.equal(split.models[0].share, 800 / 3600 * 100);
});

test('no tokens are dropped from the daily totals or the bands', () => {
  const split = series.splitModels([day('2026-12-01', EIGHT), day('2026-12-02', { 'some-unclassified-model': 50 })]);
  assert.deepEqual(split.days.map(d => d.total), [3600, 50]);
  for (const d of split.days) {
    assert.equal(split.order.reduce((sum, name) => sum + (d.tokens[name] || 0), 0), d.total);
  }
});

test('the top six are ranked over the whole window, so a narrower window can differ', () => {
  const days = [day('2026-12-01', EIGHT), day('2026-12-02', { 'claude-opus-4-8': 5000 })];
  assert.ok(series.splitModels(days).order.includes('Opus 4.8'));
  assert.ok(!series.splitModels(days.slice(0, 1)).order.includes('Opus 4.8'));
});

test('unclassified ids share the Other band but are listed one by one', () => {
  const split = series.splitModels([day('2026-12-01', { 'model-a': 900, 'model-b': 10, 'claude-opus-5': 5 })]);
  assert.deepEqual(split.order, ['Opus 5', 'Other']);
  assert.deepEqual(split.models.map(m => m.name), ['model-a', 'model-b', 'Opus 5']);
  assert.equal(split.otherCount, 2);
});

test('there is no Other band when six or fewer models used tokens', () => {
  const split = series.splitModels([day('2026-12-01', { 'claude-opus-5': 5, '<synthetic>': 0 })]);
  assert.deepEqual(split.order, ['Opus 5']);
  assert.equal(split.otherCount, 0);
  assert.equal(split.models.length, 1);
});

test('an id that names a built-in object property is counted like any other', () => {
  const split = series.splitModels([{ date: '2026-12-01', models: { constructor: 3, toString: 4 } }]);
  assert.deepEqual(split.models.map(m => m.tokens), [4, 3]);
  assert.equal(split.days[0].tokens.Other, 7);
});
