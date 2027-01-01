const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let selectionLoads, failedFigures, figureText, manualTimeText;
before(async () => {
  ({ selectionLoads, failedFigures, figureText, manualTimeText } = await import('../public/selection-figures.mjs'));
});

// What a selection's loads put on screen, and a request for it that is answered by hand
function shown() {
  const seen = [];
  const { promise, resolve, reject } = Promise.withResolvers();
  return {
    seen, request: promise, resolve, reject,
    onData: (data) => seen.push(['data', data]),
    onFailed: (error) => seen.push(['failed', error.message]),
  };
}

const settled = () => new Promise(setImmediate);

test('the answer for the current selection is shown', async () => {
  const s = shown();
  selectionLoads().load(s.request, s.onData, s.onFailed);
  s.resolve({ sessionCount: 3 });
  await settled();
  assert.deepEqual(s.seen, [['data', { sessionCount: 3 }]]);
});

test('a failed request for the current selection is reported', async () => {
  const s = shown();
  selectionLoads().load(s.request, s.onData, s.onFailed);
  s.reject(new Error('HTTP 500'));
  await settled();
  assert.deepEqual(s.seen, [['failed', 'HTTP 500']]);
});

test('an answer that comes after the selection changed is dropped', async () => {
  const s = shown();
  const loads = selectionLoads();
  loads.load(s.request, s.onData, s.onFailed);
  loads.end();
  s.resolve({ sessionCount: 3 });
  await settled();
  assert.deepEqual(s.seen, []);
});

test('a failure that comes after the selection changed does not mark the new one', async () => {
  const s = shown();
  const loads = selectionLoads();
  loads.load(s.request, s.onData, s.onFailed);
  loads.end();
  s.reject(new Error('HTTP 500'));
  await settled();
  assert.deepEqual(s.seen, []);
});

test('failed figures keep none of the previous ones, only the local machine', () => {
  assert.deepEqual(failedFigures({ sessionCount: 22, totalCost: 5, localMachine: 'desk' }),
    { error: true, localMachine: 'desk' });
});

test('figures that fail before any were known have no local machine', () => {
  assert.deepEqual(failedFigures(null), { error: true, localMachine: null });
  assert.deepEqual(failedFigures({}), { error: true, localMachine: null });
});

const dollars = (n) => `$${n || 0}`;

test('a known figure is formatted, and so is one that is not there yet', () => {
  assert.equal(figureText({ totalCost: 5 }, 'totalCost', dollars), '$5');
  assert.equal(figureText({}, 'totalCost', dollars), '$0');
});

test('a figure that could not be loaded is a dash, not a zero', () => {
  assert.equal(figureText(failedFigures({ totalCost: 5 }), 'totalCost', dollars), '—');
});

const plain = (ms) => `${ms}ms`;

test('time by hand is the time Claude took plus the time saved, whatever the multiplier', () => {
  for (const multiplier of [8, 3, 2.5, 1, 0.5]) {
    const figures = { totalDurationMs: 1000, timeSavedMs: 1000 * (multiplier - 1) };
    assert.equal(manualTimeText(figures, plain), `${1000 * multiplier}ms`);
  }
});

test('time by hand is a dash when the time saved is unknown or the figures failed', () => {
  assert.equal(manualTimeText({ totalDurationMs: 1000, timeSavedMs: null }, plain), '—');
  assert.equal(manualTimeText(failedFigures(null), plain), '—');
});

test('time by hand is zero before the figures arrive', () => {
  assert.equal(manualTimeText({}, plain), '0ms');
});
