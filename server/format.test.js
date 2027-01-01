const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let format;
before(async () => { format = await import('../public/format.mjs'); });

test('tokens are shortened to thousands and millions', () => {
  assert.equal(format.formatTokens(999), '999');
  assert.equal(format.formatTokens(1_000), '1.0K');
  assert.equal(format.formatTokens(1_500), '1.5K');
  assert.equal(format.formatTokens(1_000_000), '1.0M');
  assert.equal(format.formatTokens(2_340_000), '2.3M');
});

test('costs show cents below 100 dollars', () => {
  assert.equal(format.formatCost(0.4), '$0.40');
  assert.equal(format.formatCost(99.5), '$99.50');
  assert.equal(format.formatCost(100), '$100');
  assert.equal(format.formatCost(1234.6), '$1235');
});

test('durations are shown in hours and minutes', () => {
  assert.equal(format.formatDuration(59 * 60_000), '59m');
  assert.equal(format.formatDuration(60 * 60_000), '1h');
  assert.equal(format.formatDuration(125 * 60_000), '2h 5m');
  assert.equal(format.formatDuration(59.5 * 60_000), '1h');
});

test('long durations are broken down into years, months, days, hours and minutes', () => {
  const minutes = (n) => format.formatDuration(n * 60_000);
  const day = 24 * 60;
  assert.equal(minutes(day - 1), '23h 59m');
  assert.equal(minutes(4 * day + 7 * 60 + 34), '4d 7h 34m');
  assert.equal(minutes(871_688), '1y 7mo 27d 0h 38m');
});

test('durations keep zeros between units and drop them at the end', () => {
  const minutes = (n) => format.formatDuration(n * 60_000);
  const day = 24 * 60;
  assert.equal(minutes(day), '1d');
  assert.equal(minutes(day + 5), '1d 0h 5m');
  assert.equal(minutes(day + 60), '1d 1h');
});

test('a month is a twelfth of a 365.25-day year, so twelve months are a year', () => {
  const minutes = (n) => format.formatDuration(n * 60_000);
  const year = 365.25 * 24 * 60;
  assert.equal(minutes(year / 12 - 1), '30d 10h 29m');
  assert.equal(minutes(year / 12), '1mo');
  assert.equal(minutes(year - 1), '11mo 30d 10h 29m');
  assert.equal(minutes(year - 0.5), '1y');
  assert.equal(minutes(year), '1y');
});

test('dates are shown to the minute in local time', () => {
  assert.equal(format.formatDate(new Date(2026, 0, 5, 7, 3).getTime()), '2026-01-05 07:03');
  assert.equal(format.formatDate(new Date(2026, 11, 31, 23, 59).toISOString()), '2026-12-31 23:59');
});

test('percentages are rounded to whole numbers, with a dash for none', () => {
  assert.equal(format.formatPercent(12.5), '13%');
  assert.equal(format.formatPercent(0), '0%');
  assert.equal(format.formatPercent(null), '–');
  assert.equal(format.formatPercent(undefined), '–');
});

test('shares below one percent are not rounded to zero', () => {
  assert.equal(format.formatShare(0.4), '<1%');
  assert.equal(format.formatShare(1), '1%');
  assert.equal(format.formatShare(66.6), '67%');
});

test('missing amounts read as zero', () => {
  for (const none of [0, null, undefined]) {
    assert.equal(format.formatTokens(none), '0');
    assert.equal(format.formatCost(none), '$0.00');
    assert.equal(format.formatCount(none), 0);
    assert.equal(format.formatDuration(none), '0m');
    assert.equal(format.formatDate(none), '-');
  }
  assert.equal(format.formatCount(7), 7);
});
