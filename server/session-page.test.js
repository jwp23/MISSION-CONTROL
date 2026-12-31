const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parsePageQuery, PageQueryError, SORT_FIELDS } = require('./session-page');

const DEFAULTS = { q: '', status: null, sort: 'firstTimestamp', dir: 'desc', offset: 0, limit: 100 };

const page = (query = {}) => parsePageQuery(query);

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
