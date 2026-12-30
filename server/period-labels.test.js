const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let labels;
before(async () => { labels = await import('../public/period-labels.mjs'); });

const point = (start, partial = false) => ({ start, partial });

test('axis labels name the day, the week or the month', () => {
  assert.equal(labels.axisLabel('day', point('2026-07-06')), '7/6');
  assert.equal(labels.axisLabel('week', point('2026-07-06')), 'Week of 7/6');
  assert.equal(labels.axisLabel('month', point('2026-07-01')), "Jul '26");
});

test('tooltips say when a point covers only part of its week or month', () => {
  assert.equal(labels.tooltipLabel('week', point('2026-06-29')), 'Week of 6/29');
  assert.equal(labels.tooltipLabel('week', point('2026-06-29', true)), 'Week of 6/29 (partial)');
  assert.equal(labels.tooltipLabel('month', point('2026-07-01', true)), "Jul '26 (partial)");
});
