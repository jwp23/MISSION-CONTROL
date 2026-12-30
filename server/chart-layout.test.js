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

const run = (...vertices) => vertices.map(([index, x]) => ({ index, x }));

test('an area without gaps spans the plot through every point', () => {
  assert.deepEqual(layout.areaRuns([true, true, true], 56, 1280),
    [run([0, 56], [0, 56], [1, 696], [2, 1336], [2, 1336])]);
});

test('a single point spans the plot so that its area has width', () => {
  assert.deepEqual(layout.areaRuns([true], 56, 1280), [run([0, 56], [0, 696], [0, 1336])]);
});

test('an area breaks over exactly the points without usage', () => {
  // the hover bands of 5 points are 160, 320, 320, 320 and 160 wide
  assert.deepEqual(layout.areaRuns([true, true, false, true, false], 0, 1280), [
    run([0, 0], [0, 0], [1, 320], [1, 480]),
    run([3, 800], [3, 960], [3, 1120]),
  ]);
});

test('hovering anywhere on the plot reaches the nearest point', () => {
  assert.deepEqual(layout.hoverBands(1, 56, 1280), [{ x: 56, width: 1280 }]);
  assert.deepEqual(layout.hoverBands(2, 56, 1280), [{ x: 56, width: 640 }, { x: 696, width: 640 }]);
  assert.deepEqual(layout.hoverBands(3, 56, 1280),
    [{ x: 56, width: 320 }, { x: 376, width: 640 }, { x: 1016, width: 320 }]);
});
