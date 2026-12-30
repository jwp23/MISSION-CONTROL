const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseRange } = require('./timerange');
const { dailyUsage, usagePoints } = require('./usage-points');

const DAY_MS = 86_400_000;
const NO_RANGE = parseRange({});

function session(timestamp, tokensByModel, { cost = 1, durationMs = 1000 } = {}) {
  const sum = (kind) => Object.values(tokensByModel).reduce((n, t) => n + t[kind], 0);
  return {
    firstTimestamp: Date.parse(timestamp),
    metrics: {
      totalInputTokens: sum('input'), totalOutputTokens: sum('output'),
      totalCacheReadTokens: sum('cacheRead'), totalCacheWriteTokens: sum('cacheWrite'),
      totalCost: cost, totalDurationMs: durationMs, tokensByModel,
    },
  };
}
const tokens = (input, output = 0, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

/** `count` consecutive days of usage from `first`, no two alike. */
function days(first, count) {
  return Array.from({ length: count }, (_, i) => ({
    date: new Date(Date.parse(first) + i * DAY_MS).toISOString().slice(0, 10),
    tokens: 100 + i, cost: i, sessions: 1 + i % 3, durationMs: 1000 * i,
    models: i % 2 ? { opus: 100 + i } : { opus: 60, haiku: 40 + i },
  }));
}

const unitOver = (from, to) => usagePoints([], parseRange({ from, to })).unit;

describe('dailyUsage', () => {
  it('sums the sessions that started on each UTC day, oldest day first', () => {
    const usage = dailyUsage([
      session('2026-12-02T00:00:00Z', { opus: tokens(1) }),
      session('2026-12-01T00:00:00Z', { opus: tokens(1, 2, 3, 4), haiku: tokens(5) }, { cost: 2, durationMs: 10 }),
      session('2026-12-01T23:59:59Z', { opus: tokens(10) }, { cost: 3, durationMs: 20 }),
    ]);
    assert.deepEqual(usage, [
      { date: '2026-12-01', tokens: 25, cost: 5, sessions: 2, durationMs: 30, models: { opus: 20, haiku: 5 } },
      { date: '2026-12-02', tokens: 1, cost: 1, sessions: 1, durationMs: 1000, models: { opus: 1 } },
    ]);
  });

  it('leaves out sessions without a start time', () => {
    assert.deepEqual(dailyUsage([{ ...session('2026-12-01T00:00:00Z', {}), firstTimestamp: null }]), []);
  });

  it('counts a model named after a built-in object property like any other', () => {
    const start = '2026-12-01T00:00:00Z';
    const [day] = dailyUsage([session(start, { constructor: tokens(3) }), session(start, { constructor: tokens(4) })]);
    assert.deepEqual(day.models, { constructor: 7 });
  });
});

describe('the time a usage point covers', () => {
  it('is a day for windows up to 90 days', () => {
    assert.equal(unitOver('2026-07-01', '2026-07-01'), 'day');
    assert.equal(unitOver('2026-07-01', '2026-09-28'), 'day'); // 90 days
  });

  it('is a week from 91 days up to a year', () => {
    assert.equal(unitOver('2026-07-01', '2026-09-29'), 'week'); // 91 days
    assert.equal(unitOver('2026-01-01', '2026-12-31'), 'week');
    assert.equal(unitOver('2028-01-01', '2028-12-31'), 'week'); // leap year, 366 days
  });

  it('is a month beyond a year', () => {
    assert.equal(unitOver('2026-01-01', '2027-01-01'), 'month');
  });

  it('follows the span of the data when no range is selected', () => {
    assert.equal(usagePoints(days('2026-07-01', 90), NO_RANGE).unit, 'day');
    assert.equal(usagePoints(days('2026-07-01', 91), NO_RANGE).unit, 'week');
    assert.equal(usagePoints(days('2026-01-01', 366), NO_RANGE).unit, 'month');
  });

  it('follows the selected range, however little of it has data', () => {
    const range = parseRange({ from: '2026-01-01', to: '2026-12-31' });
    assert.equal(usagePoints(days('2026-07-01', 1), range).unit, 'week');
  });

  it('takes a missing end of the range from the data', () => {
    const usage = days('2026-07-01', 10);
    assert.equal(usagePoints(usage, parseRange({ from: '2026-01-01' })).unit, 'week');
    assert.equal(usagePoints(usage, parseRange({ to: '2027-12-31' })).unit, 'month');
  });
});

describe('usagePoints', () => {
  it('has no points without data', () => {
    assert.deepEqual(usagePoints([], NO_RANGE), { unit: 'day', points: [] });
  });

  it('keeps each day as it is when days are plotted', () => {
    const usage = days('2026-07-01', 3);
    const { points } = usagePoints(usage, NO_RANGE);
    assert.deepEqual(points, usage.map(({ date, ...totals }) => ({ start: date, end: date, partial: false, ...totals })));
  });

  it('starts weeks on Monday and ends them on Sunday, across month and year ends', () => {
    const usage = [...days('2026-12-27', 2), ...days('2027-01-03', 2)]; // Sun, Mon, Sun, Mon
    const { points } = usagePoints(usage, parseRange({ from: '2026-09-07', to: '2027-02-28' }));
    assert.deepEqual(points.map((p) => [p.start, p.end, p.tokens]), [
      ['2026-12-21', '2026-12-27', 100],
      ['2026-12-28', '2027-01-03', 201],
      ['2027-01-04', '2027-01-10', 101],
    ]);
  });

  it('runs months from the first to the last day', () => {
    const { points } = usagePoints(days('2027-01-15', 400), NO_RANGE);
    assert.deepEqual(points.slice(0, 2).map((p) => [p.start, p.end]),
      [['2027-01-01', '2027-01-31'], ['2027-02-01', '2027-02-28']]);
    assert.deepEqual([points.at(-1).start, points.at(-1).end], ['2028-02-01', '2028-02-29']);
  });

  for (const [unit, count] of [['week', 200], ['month', 500]]) {
    it(`keeps the daily totals when grouping by ${unit}`, () => {
      const usage = days('2026-01-01', count);
      const grouped = usagePoints(usage, NO_RANGE);
      assert.equal(grouped.unit, unit);
      const total = (list, pick) => list.reduce((sum, entry) => sum + (pick(entry) ?? 0), 0);
      for (const pick of [(d) => d.tokens, (d) => d.cost, (d) => d.sessions, (d) => d.durationMs,
        (d) => d.models.opus, (d) => d.models.haiku]) {
        assert.equal(total(grouped.points, pick), total(usage, pick), String(pick));
      }
    });
  }

  const partials = (grouped) => grouped.points.filter((p) => p.partial).map((p) => [p.start, p.partial]);
  const covers = (start, end) => ({ start, end });

  it('says which days of a week the selected range leaves in', () => {
    const range = parseRange({ from: '2026-07-01', to: '2026-10-04' }); // Wed to Sun
    const grouped = usagePoints(days('2026-07-01', 96), range, Date.parse('2027-01-01'));
    assert.deepEqual(partials(grouped), [['2026-06-29', covers('2026-07-01', '2026-07-05')]]);
  });

  it('says which days are left in when the range starts and ends inside one week', () => {
    const range = parseRange({ from: '2026-01-07', to: '2026-12-30' }); // Wed to Wed
    const grouped = usagePoints(days('2026-12-28', 1), range, Date.parse('2027-06-01'));
    assert.deepEqual(partials(grouped), [['2026-12-28', covers('2026-12-28', '2026-12-30')]]);
  });

  for (const [end, to] of [['open', undefined], ['in the future', '2027-03-31']]) {
    it(`covers the current week only through today when the end of the range is ${end}`, () => {
      const now = Date.parse('2026-12-30T15:00:00Z'); // Wed
      const grouped = usagePoints(days('2026-09-01', 121), parseRange({ to }), now);
      assert.deepEqual(partials(grouped).at(-1), ['2026-12-28', covers('2026-12-28', '2026-12-30')]);
    });
  }

  it('does not call the first period partial just because the data starts inside it', () => {
    const grouped = usagePoints(days('2026-07-01', 96), NO_RANGE, Date.parse('2027-01-01'));
    assert.deepEqual(partials(grouped), []);
  });

  it('never calls today partial when days are plotted', () => {
    const now = Date.parse('2026-07-03T00:00:00Z');
    assert.deepEqual(partials(usagePoints(days('2026-07-01', 3), NO_RANGE, now)), []);
  });

  it('leaves the daily usage it was given unchanged', () => {
    const usage = days('2026-01-01', 200);
    const before = structuredClone(usage);
    usagePoints(usage, NO_RANGE);
    assert.deepEqual(usage, before);
  });
});
