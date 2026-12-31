'use strict';
// Token and cost usage over time: per day, and grouped for charts of long windows.
// Dates are calendar days as 'YYYY-MM-DD' in the viewer's time zone.

const { dayOf } = require('./timerange');

const DAY_MS = 86_400_000;
const MAX_DAYS_PLOTTED_DAILY = 90;

const toDate = (ms) => new Date(ms).toISOString().slice(0, 10);

function addUsage(total, { tokens, cost, sessions, durationMs, models }) {
  total.tokens += tokens;
  total.cost += cost;
  total.sessions += sessions;
  total.durationMs += durationMs;
  for (const [model, n] of Object.entries(models)) {
    total.models[model] = (Object.hasOwn(total.models, model) ? total.models[model] : 0) + n;
  }
}

const noUsage = () => ({ tokens: 0, cost: 0, sessions: 0, durationMs: 0, models: {} });

/** Usage per day, oldest first, for the days on which a session started. */
function dailyUsage(sessions, timeZone = 'UTC') {
  const byDate = new Map();
  for (const { firstTimestamp, metrics } of sessions) {
    if (!firstTimestamp) continue;
    const date = dayOf(firstTimestamp, timeZone);
    if (!byDate.has(date)) byDate.set(date, { date, ...noUsage() });
    addUsage(byDate.get(date), {
      tokens: metrics.totalInputTokens + metrics.totalOutputTokens +
              metrics.totalCacheReadTokens + metrics.totalCacheWriteTokens,
      cost: metrics.totalCost,
      sessions: 1,
      durationMs: metrics.totalDurationMs,
      models: Object.fromEntries(Object.entries(metrics.tokensByModel || {})
        .map(([model, t]) => [model, t.input + t.output + t.cacheRead + t.cacheWrite]))
    });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Usage per month of `days` (from dailyUsage), oldest first, without a split by model. */
function monthlyRows(days) {
  const byMonth = new Map();
  for (const { date, tokens, cost, sessions, durationMs } of days) {
    const month = date.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, { month, tokens: 0, cost: 0, sessions: 0, durationMs: 0 });
    const total = byMonth.get(month);
    total.tokens += tokens;
    total.cost += cost;
    total.sessions += sessions;
    total.durationMs += durationMs;
  }
  return [...byMonth.values()];
}

/** What one chart point covers in a window from `from` to `to` (ms, both days included). */
function unitFor(from, to) {
  if (Math.floor(to / DAY_MS) - Math.floor(from / DAY_MS) < MAX_DAYS_PLOTTED_DAILY) return 'day';
  const first = new Date(from);
  const aYearLater = Date.UTC(first.getUTCFullYear() + 1, first.getUTCMonth(), first.getUTCDate());
  return to < aYearLater ? 'week' : 'month';
}

/** First and last day (ms) of the day, week (from Monday) or month that `date` is in. */
function periodAround(date, unit) {
  const day = new Date(date);
  if (unit === 'week') {
    const monday = day.getTime() - (day.getUTCDay() + 6) % 7 * DAY_MS;
    return { start: monday, end: monday + 6 * DAY_MS };
  }
  if (unit === 'month') {
    const [year, month] = [day.getUTCFullYear(), day.getUTCMonth()];
    return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 0) };
  }
  return { start: day.getTime(), end: day.getTime() };
}

/**
 * Chart points for `days` (from dailyUsage): one per day, week or month, depending on how
 * long the window is, including those without usage. The window is `range` (from
 * timerange.parseRange for `timeZone`) up to `now`; an open start falls back to the data. A window with
 * no usage at all has no points. `start` and `end` are the whole period's first and last
 * day. `partial` is false, or the first and last day covered when the period starts
 * before the range or runs past its end or `now`.
 */
function usagePoints(days, range, now = Date.now(), timeZone = 'UTC') {
  if (days.length === 0 && range.from === null) return { unit: 'day', points: [] };
  // From here on, a time stands for a calendar day and is that day's UTC midnight
  const calendarDay = (ms) => Date.parse(dayOf(ms, timeZone));
  const rangeStart = range.from === null ? null : calendarDay(range.from);
  const from = rangeStart ?? Date.parse(days[0].date);
  const last = calendarDay(Math.min(range.to ?? now, now));
  const to = days.length ? Math.max(last, Date.parse(days.at(-1).date)) : last;
  const unit = unitFor(from, to);
  if (days.length === 0) return { unit, points: [] };

  const first = rangeStart ?? -Infinity;
  const byStart = new Map();
  for (let date = from; date <= to;) {
    const { start, end } = periodAround(date, unit);
    const partial = (start < first || end > last) &&
      { start: toDate(Math.max(start, first)), end: toDate(Math.min(end, last)) };
    byStart.set(start, { start: toDate(start), end: toDate(end), partial, ...noUsage() });
    date = end + DAY_MS;
  }
  for (const day of days) addUsage(byStart.get(periodAround(day.date, unit).start), day);
  return { unit, points: [...byStart.values()] };
}

module.exports = { dailyUsage, monthlyRows, usagePoints };
