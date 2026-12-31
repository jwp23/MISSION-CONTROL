const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseRange } = require('./timerange');
const { dailyUsage, monthlyRows, usagePoints } = require('./usage-points');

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

const unitOver = (from, to) => usagePoints([], parseRange({ from, to }), Date.parse('2030-01-01')).unit;

/** Points for `usage` as they would be plotted on its last day. */
const pointsOn = (usage, range = NO_RANGE) => usagePoints(usage, range, Date.parse(usage.at(-1).date));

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

  it('dates each session by its day in the viewer time zone', () => {
    const sessions = [
      session('2026-12-30T00:36:00Z', { opus: tokens(1) }),
      session('2026-12-30T02:02:00Z', { opus: tokens(2) }),
    ];
    assert.deepEqual(dailyUsage(sessions, 'America/Los_Angeles').map((d) => [d.date, d.tokens]), [['2026-12-29', 3]]);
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

describe('monthlyRows', () => {
  it('sums the days of each month, without their models', () => {
    const day = (date, tokens, cost, sessions, durationMs) => ({ date, tokens, cost, sessions, durationMs, models: { opus: tokens } });
    assert.deepEqual(monthlyRows([
      day('2025-12-31', 5, 1, 1, 10), day('2026-01-01', 7, 2, 2, 20), day('2026-01-31', 8, 3, 1, 30), day('2026-03-01', 1, 1, 1, 1)
    ]), [
      { month: '2025-12', tokens: 5, cost: 1, sessions: 1, durationMs: 10 },
      { month: '2026-01', tokens: 15, cost: 5, sessions: 3, durationMs: 50 },
      { month: '2026-03', tokens: 1, cost: 1, sessions: 1, durationMs: 1 }
    ]);
  });

  it('is empty without usage', () => {
    assert.deepEqual(monthlyRows([]), []);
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
    assert.equal(pointsOn(days('2026-07-01', 90)).unit, 'day');
    assert.equal(pointsOn(days('2026-07-01', 91)).unit, 'week');
    assert.equal(pointsOn(days('2026-01-01', 366)).unit, 'month');
  });

  it('follows the selected range, however little of it has data', () => {
    const range = parseRange({ from: '2026-01-01', to: '2026-12-31' });
    assert.equal(pointsOn(days('2026-07-01', 1), range).unit, 'week');
  });

  it('runs a window with an open end through today, and takes an open start from the data', () => {
    const usage = days('2026-07-01', 10);
    const now = Date.parse('2027-08-01');
    assert.equal(pointsOn(usage, parseRange({ from: '2026-01-01' })).unit, 'week');
    assert.equal(usagePoints(usage, NO_RANGE, now).unit, 'month');
    assert.equal(usagePoints(usage, parseRange({ to: '2026-07-10' }), now).unit, 'day');
  });
});

describe('usagePoints', () => {
  it('has no points without data', () => {
    assert.deepEqual(usagePoints([], NO_RANGE), { unit: 'day', points: [] });
  });

  it('keeps each day as it is when days are plotted', () => {
    const usage = days('2026-07-01', 3);
    const { points } = pointsOn(usage);
    assert.deepEqual(points, usage.map(({ date, ...totals }) => ({ start: date, end: date, partial: false, ...totals })));
  });

  it('starts weeks on Monday and ends them on Sunday, across month and year ends', () => {
    const usage = [...days('2026-12-27', 2), ...days('2027-01-03', 2)]; // Sun, Mon, Sun, Mon
    const { points } = usagePoints(usage, parseRange({ from: '2026-09-07', to: '2027-01-10' }));
    assert.deepEqual(points.filter((p) => p.tokens > 0).map((p) => [p.start, p.end, p.tokens]), [
      ['2026-12-21', '2026-12-27', 100],
      ['2026-12-28', '2027-01-03', 201],
      ['2027-01-04', '2027-01-10', 101],
    ]);
  });

  it('runs months from the first to the last day', () => {
    const { points } = pointsOn(days('2027-01-15', 400));
    assert.deepEqual(points.slice(0, 2).map((p) => [p.start, p.end]),
      [['2027-01-01', '2027-01-31'], ['2027-02-01', '2027-02-28']]);
    assert.deepEqual([points.at(-1).start, points.at(-1).end], ['2028-02-01', '2028-02-29']);
  });

  for (const [unit, count] of [['week', 200], ['month', 500]]) {
    it(`keeps the daily totals when grouping by ${unit}`, () => {
      const usage = days('2026-01-01', count);
      const grouped = pointsOn(usage);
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
    assert.deepEqual(partials(grouped), [
      ['2026-01-05', covers('2026-01-07', '2026-01-11')],
      ['2026-12-28', covers('2026-12-28', '2026-12-30')],
    ]);
  });

  for (const [end, to] of [['open', undefined], ['in the future', '2027-03-31']]) {
    it(`covers the current week only through today when the end of the range is ${end}`, () => {
      const now = Date.parse('2026-12-30T15:00:00Z'); // Wed
      const grouped = usagePoints(days('2026-09-01', 121), parseRange({ to }), now);
      assert.deepEqual(partials(grouped).at(-1), ['2026-12-28', covers('2026-12-28', '2026-12-30')]);
    });
  }

  it('does not call the first period partial just because the data starts inside it', () => {
    assert.deepEqual(partials(pointsOn(days('2026-07-01', 96))), []);
  });

  it('never calls today partial when days are plotted', () => {
    const now = Date.parse('2026-07-03T00:00:00Z');
    assert.deepEqual(partials(usagePoints(days('2026-07-01', 3), NO_RANGE, now)), []);
  });

  it('leaves the daily usage it was given unchanged', () => {
    const usage = days('2026-01-01', 200);
    const before = structuredClone(usage);
    pointsOn(usage);
    assert.deepEqual(usage, before);
  });

  const starts = (grouped) => grouped.points.map((p) => [p.start, p.tokens]);
  const usageOn = (date, tokens) => ({ date, tokens, cost: 1, sessions: 1, durationMs: 1, models: { opus: tokens } });

  it('has a point with nothing in it for each day without usage', () => {
    const grouped = pointsOn([usageOn('2026-07-01', 5), usageOn('2026-07-04', 7)]);
    assert.deepEqual(starts(grouped), [['2026-07-01', 5], ['2026-07-02', 0], ['2026-07-03', 0], ['2026-07-04', 7]]);
    assert.deepEqual(grouped.points[1], {
      start: '2026-07-02', end: '2026-07-02', partial: false,
      tokens: 0, cost: 0, sessions: 0, durationMs: 0, models: {},
    });
  });

  it('runs from the selected start to the selected end, with or without usage there', () => {
    const range = parseRange({ from: '2026-07-01', to: '2026-07-04' });
    const grouped = usagePoints([usageOn('2026-07-02', 5)], range, Date.parse('2027-01-01'));
    assert.deepEqual(starts(grouped), [['2026-07-01', 0], ['2026-07-02', 5], ['2026-07-03', 0], ['2026-07-04', 0]]);
  });

  it('stops at today when the range ends later', () => {
    const range = parseRange({ to: '2026-07-31' });
    const grouped = usagePoints([usageOn('2026-07-01', 5)], range, Date.parse('2026-07-03T09:00:00Z'));
    assert.deepEqual(starts(grouped), [['2026-07-01', 5], ['2026-07-02', 0], ['2026-07-03', 0]]);
  });

  it('stops at today in the viewer time zone', () => {
    const now = Date.parse('2026-07-03T02:00:00Z'); // evening of July 2 in Los Angeles
    const grouped = usagePoints([usageOn('2026-07-01', 5)], NO_RANGE, now, 'America/Los_Angeles');
    assert.deepEqual(starts(grouped), [['2026-07-01', 5], ['2026-07-02', 0]]);
  });

  for (const tz of ['America/Los_Angeles', 'Asia/Kolkata']) {
    it(`covers exactly the selected days in ${tz}`, () => {
      const range = parseRange({ from: '2026-07-01', to: '2026-07-04', tz });
      const grouped = usagePoints([usageOn('2026-07-02', 5)], range, Date.parse('2027-01-01'), tz);
      assert.deepEqual(starts(grouped), [['2026-07-01', 0], ['2026-07-02', 5], ['2026-07-03', 0], ['2026-07-04', 0]]);
    });
  }

  it('fills the weeks and months without usage', () => {
    const weeks = usagePoints([usageOn('2026-01-05', 5)], NO_RANGE, Date.parse('2026-04-15'));
    assert.equal(weeks.unit, 'week');
    assert.equal(weeks.points.length, 15);
    const months = usagePoints([usageOn('2025-01-05', 5), usageOn('2026-03-01', 7)], NO_RANGE, Date.parse('2026-03-01'));
    assert.deepEqual([months.unit, months.points.length], ['month', 15]);
  });

  it('has no points when the selected range has no usage at all', () => {
    const range = parseRange({ from: '2026-07-01', to: '2026-07-04' });
    assert.deepEqual(usagePoints([], range, Date.parse('2027-01-01')).points, []);
  });
});
