const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parsePageQuery, pageRows, PageQueryError, SORT_FIELDS } = require('./session-page');

const DEFAULTS = { q: '', status: null, sort: 'firstTimestamp', dir: 'desc', offset: 0, limit: 100 };

const page = (query = {}) => parsePageQuery(query);
const ids = (rows, query) => pageRows(rows, page(query)).rows.map((r) => r.sessionId);

describe('parsePageQuery', () => {
  it('defaults every parameter', () => {
    assert.deepEqual(page(), DEFAULTS);
  });

  it('reads every parameter, trimming q', () => {
    assert.deepEqual(page({ q: ' Fix ', status: 'wip', sort: 'totalCost', dir: 'asc', offset: '200', limit: '50' }),
      { q: 'Fix', status: 'wip', sort: 'totalCost', dir: 'asc', offset: 200, limit: 50 });
  });

  it('caps the limit at 500', () => {
    assert.equal(page({ limit: '9999' }).limit, 500);
  });

  it('sorts by every sortable column', () => {
    assert.deepEqual(SORT_FIELDS, ['firstTimestamp', 'lastTimestamp', 'projectName', 'machine', 'summary',
      'primaryModel', 'subagentCount', 'totalTokens', 'totalCost', 'durationMs', 'turnCount']);
    for (const sort of SORT_FIELDS) assert.equal(page({ sort }).sort, sort);
  });

  const invalid = [
    ['sort', 'toString'], ['dir', 'up'], ['status', 'done'], ['offset', '-1'], ['offset', '1.5'],
    ['limit', '0'], ['limit', 'abc'],
    ...['q', 'status', 'sort', 'dir', 'offset', 'limit', 'project', 'machine', 'from', 'to', 'tz']
      .map((name) => [name, ['1', '2']])
  ];
  for (const [name, value] of invalid) {
    it(`rejects ${name}=${JSON.stringify(value)}, naming it`, () => {
      assert.throws(() => page({ [name]: value }),
        (err) => err instanceof PageQueryError && err.message.includes(name));
    });
  }
});

describe('pageRows', () => {
  const tied = ['d', 'a', 'e', 'c', 'b'].map((sessionId) => ({ sessionId, totalCost: 1 }));

  for (const dir of ['asc', 'desc']) {
    it(`pages tied rows by ascending session id when sorting ${dir}`, () => {
      const pages = [0, 2, 4].map((offset) =>
        ids(tied, { sort: 'totalCost', dir, offset: String(offset), limit: '2' }));
      assert.deepEqual(pages, [['a', 'b'], ['c', 'd'], ['e']]);
    });
  }

  it('sorts newest first by default, without reordering its input', () => {
    const rows = [{ sessionId: 'old', firstTimestamp: 1 }, { sessionId: 'new', firstTimestamp: 2 }];
    assert.deepEqual(ids(rows), ['new', 'old']);
    assert.equal(rows[0].sessionId, 'old');
  });

  it('sorts numbers by value', () => {
    const rows = [{ sessionId: 'a', turnCount: 9 }, { sessionId: 'b', turnCount: 10 }];
    assert.deepEqual(ids(rows, { sort: 'turnCount', dir: 'asc' }), ['a', 'b']);
  });

  it('sorts text ignoring case', () => {
    const rows = [{ sessionId: '1', summary: 'cherry' }, { sessionId: '2', summary: 'Banana' },
      { sessionId: '3', summary: 'apple' }];
    assert.deepEqual(ids(rows, { sort: 'summary', dir: 'asc' }), ['3', '2', '1']);
  });

  it('sorts missing values lowest', () => {
    const rows = [{ sessionId: 'none' }, { sessionId: 'zero', totalCost: 0, machine: 'alpha' },
      { sessionId: 'null', totalCost: null, machine: null }];
    assert.deepEqual(ids(rows, { sort: 'totalCost', dir: 'asc' }), ['none', 'null', 'zero']);
    assert.deepEqual(ids(rows, { sort: 'totalCost', dir: 'desc' }), ['zero', 'none', 'null']);
    assert.deepEqual(ids(rows, { sort: 'machine', dir: 'desc' }), ['zero', 'none', 'null']);
  });

  const searchable = [
    { sessionId: 'by-summary', summary: 'Fix the Needle' },
    { sessionId: 'by-name', sessionName: 'NEEDLE work' },
    { sessionId: 'by-NeedLe-id' },
    { sessionId: 'by-history', summary: 'other', historyText: 'a needle in here' },
    { sessionId: 'unmatched', summary: null, sessionName: null }
  ];

  it('matches q on summary, session name, session id and history text, ignoring case', () => {
    assert.deepEqual(ids(searchable, { q: 'nEEdle' }).sort(),
      ['by-NeedLe-id', 'by-history', 'by-name', 'by-summary']);
  });

  it('matches q as literal text', () => {
    const rows = [{ sessionId: '1', summary: 'at 50%_a done' }, { sessionId: '2', summary: 'at 50xxa done' },
      { sessionId: '3', summary: '50%ba' }];
    assert.deepEqual(ids(rows, { q: '50%_a' }), ['1']);
  });

  it('ignores the case of accented letters', () => {
    assert.deepEqual(ids([{ sessionId: '1', summary: 'CAFÉ' }], { q: 'é' }), ['1']);
  });

  it('keeps only WIP sessions when asked', () => {
    const rows = [{ sessionId: 'a', status: 'wip' }, { sessionId: 'b', status: 'complete' }, { sessionId: 'c' }];
    assert.deepEqual(ids(rows, { status: 'wip' }), ['a']);
  });

  it('counts every match in the total, not only those on the page', () => {
    const result = pageRows(searchable, page({ q: 'needle', limit: '1', offset: '1' }));
    assert.equal(result.total, 4);
    assert.equal(result.rows.length, 1);
  });

  it('never returns the history text', () => {
    for (const row of pageRows(searchable, page()).rows) assert.equal('historyText' in row, false);
    assert.equal(searchable[3].historyText, 'a needle in here');
  });
});
