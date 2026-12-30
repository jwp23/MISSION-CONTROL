const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let layout;
before(async () => { layout = await import('../public/chart-layout.mjs'); });

test('every label is shown when they all fit', () => {
  assert.equal(layout.labelIntervalFor(10, 1000, 44), 1);
});

test('labels thin out so that the ones shown never overlap', () => {
  for (const [count, plotWidth] of [[199, 1600], [199, 680], [365, 680], [31, 680]]) {
    const interval = layout.labelIntervalFor(count, plotWidth, 44);
    assert.ok(interval * plotWidth / count >= 44, `${count} days in ${plotWidth}px`);
  }
});

test('a wider plot shows more labels', () => {
  assert.ok(layout.labelIntervalFor(199, 1600, 44) < layout.labelIntervalFor(199, 680, 44));
});
