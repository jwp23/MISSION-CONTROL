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

test('area vertices spread the points evenly across the plot', () => {
  assert.deepEqual(layout.areaVertices(3, 56, 1280), [
    { index: 0, x: 56 }, { index: 1, x: 696 }, { index: 2, x: 1336 },
  ]);
});

test('a single point spans the plot so that its area has width', () => {
  assert.deepEqual(layout.areaVertices(1, 56, 1280), [{ index: 0, x: 56 }, { index: 0, x: 1336 }]);
});

test('hovering anywhere on the plot reaches the nearest point', () => {
  assert.deepEqual(layout.hoverBands(1, 56, 1280), [{ x: 56, width: 1280 }]);
  assert.deepEqual(layout.hoverBands(2, 56, 1280), [{ x: 56, width: 640 }, { x: 696, width: 640 }]);
  assert.deepEqual(layout.hoverBands(3, 56, 1280),
    [{ x: 56, width: 320 }, { x: 376, width: 640 }, { x: 1016, width: 320 }]);
});
