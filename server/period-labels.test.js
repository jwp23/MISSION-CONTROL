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

test('tooltips say which days a partial week or month covers', () => {
  assert.equal(labels.tooltipLabel('week', point('2026-06-29')), 'Week of 6/29');
  assert.equal(labels.tooltipLabel('week', point('2026-06-29', { start: '2026-07-01', end: '2026-07-05' })),
    'Week of 6/29 (partial: 7/1–7/5)');
  assert.equal(labels.tooltipLabel('month', point('2026-07-01', { start: '2026-07-01', end: '2026-07-01' })),
    "Jul '26 (partial: 7/1)");
});

test('tooltips say when a point has no usage', () => {
  assert.equal(labels.usageSummary('day', { ...point('2026-07-06'), sessions: 0 }, '5 tokens'), '7/6: no usage');
  assert.equal(labels.usageSummary('day', { ...point('2026-07-06'), sessions: 2 }, '5 tokens'), '7/6: 5 tokens');
});
