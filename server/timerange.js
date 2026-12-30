'use strict';
function toMs(ts) {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : null;
  if (typeof ts === 'string') { const n = Date.parse(ts); return Number.isFinite(n) ? n : null; }
  return null;
}
const DAY_MS = 86_400_000;
const dayFormats = new Map(); // time zone -> Intl.DateTimeFormat, which is slow to build

const newDayFormat = (timeZone) => new Intl.DateTimeFormat('en-US',
  { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

function dayFormat(timeZone) {
  if (!dayFormats.has(timeZone)) dayFormats.set(timeZone, newDayFormat(timeZone));
  return dayFormats.get(timeZone);
}

/**
 * The canonical name of the time zone `tz`, or 'UTC' when it names none. Request input
 * goes through here, so that the formatter cache cannot be grown by respelling a zone.
 */
function toTimeZone(tz) {
  if (typeof tz !== 'string') return 'UTC';
  try {
    return newDayFormat(tz).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

/** The calendar day, 'YYYY-MM-DD', that the instant `ts` falls on in `timeZone`. */
function dayOf(ts, timeZone = 'UTC') {
  const parts = Object.fromEntries(dayFormat(timeZone).formatToParts(toMs(ts)).map((p) => [p.type, p.value]));
  return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
}

/**
 * First instant of the calendar day that begins at `utcMidnight` in UTC. Searched for
 * rather than computed from an offset, so that days whose midnight is skipped or
 * repeated by daylight saving need no special case.
 */
function startOfDay(utcMidnight, timeZone) {
  // Padded so that days compare as strings past the year 9999
  const sortable = (day) => day.padStart(11, '0');
  const day = sortable(dayOf(utcMidnight));
  let before = utcMidnight - 2 * DAY_MS;
  let onOrAfter = utcMidnight + 2 * DAY_MS;
  while (onOrAfter - before > 1) {
    const middle = Math.floor((before + onOrAfter) / 2);
    if (sortable(dayOf(middle, timeZone)) < day) before = middle;
    else onOrAfter = middle;
  }
  return onOrAfter;
}

/** UTC midnight of the date `s`, or null when it is not a real 'YYYY-MM-DD' date. */
function parseDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const n = Date.parse(s + 'T00:00:00.000Z');
  // Day overflow such as 02-30 does not round-trip
  return Number.isFinite(n) && dayOf(n) === s ? n : null;
}
/** The instants a `from`/`to` query covers, as whole days in the `tz` time zone. */
function parseRange(query) {
  const timeZone = toTimeZone(query.tz);
  const from = parseDay(query.from);
  const to = parseDay(query.to);
  return {
    from: from === null ? null : startOfDay(from, timeZone),
    to: to === null ? null : startOfDay(to + DAY_MS, timeZone) - 1
  };
}
function inRange(ts, range) {
  const n = toMs(ts);
  if (n === null) return false;
  if (range.from !== null && n < range.from) return false;
  if (range.to !== null && n > range.to) return false;
  return true;
}
function filterSessions(sessions, range) {
  if (range.from === null && range.to === null) return sessions;
  return sessions.filter((s) => inRange(s.firstTimestamp, range));
}
function filterByProject(sessions, projectKey) {
  if (!projectKey) return sessions;
  return sessions.filter((s) => s.projectKey === projectKey);
}
function filterByMachine(sessions, machine) {
  if (!machine) return sessions;
  return sessions.filter((s) => s.machine === machine);
}
module.exports = { toMs, toTimeZone, dayOf, parseRange, inRange, filterSessions, filterByProject, filterByMachine };
