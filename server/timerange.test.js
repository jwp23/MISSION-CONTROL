const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { toTimeZone, dayOf, parseRange, inRange, filterSessions, filterByProject, filterByMachine } = require('./timerange');

describe('parseRange', () => {
  it('parses from/to as UTC day bounds', () => {
    const r = parseRange({ from: '2026-04-01', to: '2026-04-30' });
    assert.equal(r.from, Date.parse('2026-04-01T00:00:00.000Z'));
    assert.equal(r.to, Date.parse('2026-04-30T23:59:59.999Z'));
  });
  it('missing or invalid params yield null bounds', () => {
    assert.deepEqual(parseRange({}), { from: null, to: null });
    assert.deepEqual(parseRange({ from: 'garbage' }), { from: null, to: null });
  });
  it('rejects day overflow dates (2026-02-30)', () => {
    assert.deepEqual(parseRange({ from: '2026-02-30' }), { from: null, to: null });
  });
  it('rejects month overflow dates (2026-13-01)', () => {
    assert.deepEqual(parseRange({ to: '2026-13-01' }), { from: null, to: null });
  });
});

describe('parseRange in the viewer time zone', () => {
  const bounds = (from, to, tz) => {
    const r = parseRange({ from, to, tz });
    return [new Date(r.from).toISOString(), new Date(r.to).toISOString()];
  };
  it('runs from local midnight to the last millisecond of the local day', () => {
    assert.deepEqual(bounds('2026-12-29', '2026-12-29', 'America/Los_Angeles'),
      ['2026-12-29T08:00:00.000Z', '2026-12-30T07:59:59.999Z']);
    assert.deepEqual(bounds('2026-12-29', '2026-12-29', 'Asia/Kolkata'),
      ['2026-12-28T18:30:00.000Z', '2026-12-29T18:29:59.999Z']);
  });
  it('follows daylight saving, which makes a day 23 or 25 hours long', () => {
    assert.deepEqual(bounds('2026-03-08', '2026-03-08', 'America/Los_Angeles'),
      ['2026-03-08T08:00:00.000Z', '2026-03-09T06:59:59.999Z']);
    assert.deepEqual(bounds('2026-11-01', '2026-11-01', 'America/Los_Angeles'),
      ['2026-11-01T07:00:00.000Z', '2026-11-02T07:59:59.999Z']);
  });
  it('starts a day whose midnight is skipped at its first instant', () => {
    assert.deepEqual(bounds('2026-09-06', '2026-09-06', 'America/Santiago'),
      ['2026-09-06T04:00:00.000Z', '2026-09-07T02:59:59.999Z']);
  });
  it('keeps the whole of a day at either end of the four-digit years', () => {
    assert.deepEqual(bounds('0999-01-01', '9999-12-31', 'UTC'),
      ['0999-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']);
  });
  it('uses UTC days for an unknown time zone', () => {
    for (const tz of ['Mars/Olympus_Mons', '', ['Asia/Kolkata', 'UTC']]) {
      assert.deepEqual(bounds('2026-12-29', '2026-12-29', tz),
        ['2026-12-29T00:00:00.000Z', '2026-12-29T23:59:59.999Z'], String(tz));
    }
  });
});

describe('toTimeZone', () => {
  // One name per zone, however it is spelled, keeps the formatter cache bounded
  it('gives every spelling of a time zone the same name', () => {
    assert.equal(toTimeZone('amERICA/los_ANGELES'), 'America/Los_Angeles');
  });
});

describe('dayOf', () => {
  const evening = Date.parse('2026-12-30T02:02:00Z');
  it('names the calendar day an instant falls on in a time zone', () => {
    assert.equal(dayOf(evening, 'America/Los_Angeles'), '2026-12-29');
    assert.equal(dayOf(evening), '2026-12-30');
  });
  it('accepts an ISO-string instant', () => {
    assert.equal(dayOf('2026-12-30T02:02:00Z', 'America/Los_Angeles'), '2026-12-29');
  });
});

describe('filterSessions', () => {
  const mk = (iso) => ({ firstTimestamp: Date.parse(iso) });
  const sessions = [mk('2026-03-15T12:00:00Z'), mk('2026-04-10T12:00:00Z'), mk('2026-05-01T12:00:00Z')];
  it('keeps only sessions inside the window', () => {
    const r = parseRange({ from: '2026-04-01', to: '2026-04-30' });
    assert.equal(filterSessions(sessions, r).length, 1);
  });
  it('open bounds pass everything and return the same array', () => {
    const r = parseRange({});
    assert.equal(filterSessions(sessions, r), sessions);
  });
  it('accepts ISO-string firstTimestamp', () => {
    const r = parseRange({ from: '2026-04-01' });
    assert.equal(filterSessions([{ firstTimestamp: '2026-04-10T00:00:00Z' }], r).length, 1);
  });
});

describe('filterByProject', () => {
  const sessions = [
    { projectKey: '-home-a', firstTimestamp: 1 },
    { projectKey: '-home-b', firstTimestamp: 2 },
    { projectKey: '-home-a', firstTimestamp: 3 }
  ];
  it('keeps only sessions matching the projectKey', () => {
    const filtered = filterByProject(sessions, '-home-a');
    assert.equal(filtered.length, 2);
    assert.ok(filtered.every((s) => s.projectKey === '-home-a'));
  });
  it('returns the same array unchanged when projectKey is falsy', () => {
    assert.equal(filterByProject(sessions, undefined), sessions);
    assert.equal(filterByProject(sessions, ''), sessions);
  });
  it('composes with filterSessions (project filter applied first)', () => {
    const withDates = [
      { projectKey: '-home-a', firstTimestamp: Date.parse('2026-03-01T00:00:00Z') },
      { projectKey: '-home-a', firstTimestamp: Date.parse('2026-08-01T00:00:00Z') },
      { projectKey: '-home-b', firstTimestamp: Date.parse('2026-08-01T00:00:00Z') }
    ];
    const range = parseRange({ from: '2026-08-01', to: '2026-08-31' });
    const result = filterSessions(filterByProject(withDates, '-home-a'), range);
    assert.equal(result.length, 1);
    assert.equal(result[0].projectKey, '-home-a');
  });
});

describe('filterByMachine', () => {
  const sessions = [{ machine: 'a' }, { machine: 'b' }, { machine: null }];
  it('passes through with no machine', () => assert.equal(filterByMachine(sessions, undefined).length, 3));
  it('filters by machine', () => assert.deepEqual(filterByMachine(sessions, 'a'), [{ machine: 'a' }]));
});
