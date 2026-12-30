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

// One day of usage, keyed by raw model id.
const day = (date, models) => ({ date, models });

// Eight classified models, biggest first.
const EIGHT = {
  'claude-opus-5-6': 800, 'claude-sonnet-5-6': 700, 'claude-fable-5-2': 600,
  'claude-haiku-5-5': 500, 'claude-opus-5-5': 400, 'claude-sonnet-5-5': 300,
  'claude-opus-4-8': 200, 'claude-haiku-4-5-20251001': 100,
};

test('every model gets its own band and color, however many there are', () => {
  const split = series.splitModels([day('2026-12-01', Object.fromEntries(IDS.map((id, i) => [id, i + 1])))]);
  assert.equal(split.order.length, IDS.length);
  assert.deepEqual(split.order.toSorted(), split.models.map(m => m.name).toSorted());
  assert.equal(new Set(split.models.map(m => m.color)).size, IDS.length);
});

test('unclassified ids keep their raw id and get their own shade of grey', () => {
  const split = series.splitModels([day('2026-12-01', { 'model-b': 10, 'model-a': 900, 'claude-opus-5': 5 })]);
  assert.deepEqual(split.order, ['Opus 5', 'model-a', 'model-b']);
  const greys = split.models.filter(m => m.name.startsWith('model-')).map(m => m.color);
  assert.equal(new Set(greys).size, 2);
  for (const grey of greys) assert.match(grey, /^hsl\(214, 15%, /);
});

test('models are ranked by average daily share, so a busy past does not bury recent models', () => {
  const split = series.splitModels([
    day('2026-12-01', { 'claude-opus-4-8': 1_000_000 }),
    day('2026-12-02', { 'claude-opus-5-6': 60, 'claude-sonnet-5-6': 40 }),
    day('2026-12-03', { 'claude-opus-5-6': 80, 'claude-sonnet-5-6': 20 }),
  ]);
  assert.deepEqual(split.models.map(m => [m.name, Math.round(m.share)]),
    [['Opus 5.6', 47], ['Opus 4.8', 33], ['Sonnet 5.6', 20]]);
  assert.deepEqual(split.models.map(m => m.tokens), [140, 1_000_000, 60]);
});

test('days without usage do not dilute the average share', () => {
  const split = series.splitModels([day('2026-12-01', {}), day('2026-12-02', { 'claude-opus-5': 7 })]);
  assert.equal(split.models[0].share, 100);
  assert.deepEqual(split.days[0], { date: '2026-12-01', total: 0, models: [] });
});

test('each day lists the models used that day, largest first, with share and color', () => {
  const split = series.splitModels([
    day('2026-12-01', { 'claude-haiku-5-5': 25, 'claude-opus-5': 75, 'claude-sonnet-5': 0 }),
    day('2026-12-02', { 'claude-sonnet-5': 9 }),
  ]);
  const colorOf = name => split.models.find(m => m.name === name).color;
  assert.deepEqual(split.days[0], {
    date: '2026-12-01',
    total: 100,
    models: [
      { name: 'Opus 5', tokens: 75, share: 75, color: colorOf('Opus 5') },
      { name: 'Haiku 5.5', tokens: 25, share: 25, color: colorOf('Haiku 5.5') },
    ],
  });
});

test('no tokens are dropped from the daily totals or the model totals', () => {
  const split = series.splitModels([day('2026-12-01', EIGHT), day('2026-12-02', { 'some-unclassified-model': 50 })]);
  assert.deepEqual(split.days.map(d => d.total), [3600, 50]);
  for (const d of split.days) assert.equal(d.models.reduce((sum, m) => sum + m.tokens, 0), d.total);
  assert.equal(split.models.reduce((sum, m) => sum + m.tokens, 0), 3650);
});

test('ids of the same model with different date suffixes are one band', () => {
  const split = series.splitModels([day('2026-12-01', { 'claude-haiku-4-5-20251001': 3, 'claude-haiku-4-5': 1 })]);
  assert.deepEqual(split.order, ['Haiku 4.5']);
  assert.equal(split.days[0].models[0].tokens, 4);
});

test('models that used no tokens are neither drawn nor listed', () => {
  const split = series.splitModels([day('2026-12-01', { 'claude-opus-5': 5, '<synthetic>': 0 })]);
  assert.deepEqual(split.order, ['Opus 5']);
  assert.equal(split.models.length, 1);
});

test('an id that names a built-in object property is counted like any other', () => {
  const split = series.splitModels([day('2026-12-01', { constructor: 3, toString: 4 })]);
  assert.deepEqual(split.models.map(m => [m.name, m.tokens]), [['toString', 4], ['constructor', 3]]);
  assert.equal(split.days[0].total, 7);
});
