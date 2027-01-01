const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');

let createSessionList, measuredText, wipCountsByProject, wipTotalText;
before(async () => {
  ({ createSessionList, measuredText, wipCountsByProject, wipTotalText } = await import('../public/session-list.mjs'));
});

const row = (sessionId, over = {}) => ({ sessionId, status: null, summary: sessionId, ...over });
const ids = (state) => state.rows.map((r) => r.sessionId);

/** A list whose requests the test answers by hand, in any order. */
function listWithRequests() {
  const requests = [];
  const reported = [];
  const list = createSessionList({
    fetchPage(queryString, offset) {
      const { promise, resolve, reject } = Promise.withResolvers();
      const answered = (settle) => async (value) => {
        settle(value);
        await new Promise(setImmediate); // the list has seen the answer
      };
      requests.push({ queryString, offset, resolve: answered(resolve), reject: answered(reject) });
      return promise;
    },
    onChange: (state) => reported.push(state)
  });
  return { list, requests, reported, latest: () => reported.at(-1) };
}

describe('createSessionList', () => {
  it('asks for the first page of a query and reports its rows', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('sort=totalCost');
    assert.deepEqual(latest(), { rows: [], total: null, loading: true, error: null });
    assert.deepEqual([requests[0].queryString, requests[0].offset], ['sort=totalCost', 0]);

    await requests[0].resolve({ total: 3, rows: [row('a'), row('b')] });
    assert.deepEqual(latest(), { rows: [row('a'), row('b')], total: 3, loading: false, error: null });
  });

  it('clears the rows as soon as another query is shown', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('q=one');
    await requests[0].resolve({ total: 3, rows: [row('a')] });
    list.show('q=two');
    assert.deepEqual(latest(), { rows: [], total: null, loading: true, error: null });
    assert.deepEqual([requests[1].queryString, requests[1].offset], ['q=two', 0]);
  });

  it('appends the next page after the rows already loaded', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('q=one');
    await requests[0].resolve({ total: 3, rows: [row('a'), row('b')] });
    list.loadMore();
    assert.deepEqual([requests[1].queryString, requests[1].offset], ['q=one', 2]);
    assert.deepEqual([ids(latest()), latest().loading], [['a', 'b'], true]);

    await requests[1].resolve({ total: 3, rows: [row('c')] });
    assert.deepEqual([ids(latest()), latest().loading], [['a', 'b', 'c'], false]);
  });

  it('asks for nothing more while loading, or once every row is loaded', async () => {
    const { list, requests } = listWithRequests();
    list.loadMore();
    assert.equal(requests.length, 0, 'before any query is shown');
    list.show('q=one');
    list.loadMore();
    assert.equal(requests.length, 1, 'during the first page');

    await requests[0].resolve({ total: 2, rows: [row('a')] });
    list.loadMore();
    list.loadMore();
    assert.equal(requests.length, 2, 'during a later page');

    await requests[1].resolve({ total: 2, rows: [row('b')] });
    list.loadMore();
    assert.equal(requests.length, 2, 'at the end');
  });

  it('asks for nothing more when no row matches', async () => {
    const { list, requests } = listWithRequests();
    list.show('q=none');
    await requests[0].resolve({ total: 0, rows: [] });
    list.loadMore();
    assert.equal(requests.length, 1);
  });

  it('ignores an earlier query that is answered last', async () => {
    const { list, requests, reported, latest } = listWithRequests();
    list.show('q=old');
    list.show('q=new');
    await requests[1].resolve({ total: 1, rows: [row('new')] });
    const count = reported.length;
    await requests[0].resolve({ total: 9, rows: [row('old')] });
    assert.equal(reported.length, count);
    assert.deepEqual([ids(latest()), latest().total], [['new'], 1]);
  });

  it('ignores a later page of an earlier query, answered while the new one loads', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('q=old');
    await requests[0].resolve({ total: 9, rows: [row('old-1')] });
    list.loadMore();
    list.show('q=new');
    await requests[1].resolve({ total: 9, rows: [row('old-2')] });
    assert.deepEqual(latest(), { rows: [], total: null, loading: true, error: null });
    await requests[2].resolve({ total: 1, rows: [row('new')] });
    assert.deepEqual(ids(latest()), ['new']);
  });

  it('ignores an earlier query that fails last', async () => {
    const { list, requests, reported, latest } = listWithRequests();
    list.show('q=old');
    list.show('q=new');
    await requests[1].resolve({ total: 1, rows: [row('new')] });
    const count = reported.length;
    await requests[0].reject(new Error('late'));
    assert.equal(reported.length, count);
    assert.equal(latest().error, null);
  });

  it('keeps the loaded rows when a page fails, and loadMore() tries it again', async () => {
    const { list, requests, latest } = listWithRequests();
    const failure = new Error('offline');
    list.show('q=one');
    await requests[0].resolve({ total: 2, rows: [row('a')] });
    list.loadMore();
    await requests[1].reject(failure);
    assert.deepEqual(latest(), { rows: [row('a')], total: 2, loading: false, error: failure });

    list.loadMore();
    assert.equal(requests[2].offset, 1);
    assert.deepEqual([latest().loading, latest().error], [true, null]);
    await requests[2].resolve({ total: 2, rows: [row('b')] });
    assert.deepEqual(ids(latest()), ['a', 'b']);
  });

  it('tries the first page again after it failed', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('q=one');
    await requests[0].reject(new Error('offline'));
    list.loadMore();
    assert.deepEqual([requests[1].queryString, requests[1].offset], ['q=one', 0]);
    await requests[1].resolve({ total: 1, rows: [row('a')] });
    assert.deepEqual(ids(latest()), ['a']);
  });

  it('changes one row where it stands, also while a page is loading', async () => {
    const { list, requests, latest } = listWithRequests();
    list.show('q=one');
    await requests[0].resolve({ total: 3, rows: [row('a'), row('b')] });
    list.update('a', { status: 'wip' });
    assert.deepEqual(latest().rows, [row('a', { status: 'wip' }), row('b')]);

    list.loadMore();
    list.update('b', { summary: 'Edited' });
    assert.equal(latest().loading, true);
    await requests[1].resolve({ total: 3, rows: [row('c')] });
    assert.deepEqual(latest().rows, [row('a', { status: 'wip' }), row('b', { summary: 'Edited' }), row('c')]);
  });

  it('reports nothing and asks for nothing after close()', async () => {
    const { list, requests, reported } = listWithRequests();
    list.show('q=one');
    await requests[0].resolve({ total: 2, rows: [row('a')] });
    list.loadMore();
    list.close();
    const count = reported.length;
    await requests[1].resolve({ total: 2, rows: [row('b')] });
    list.update('a', { status: 'wip' });
    list.loadMore();
    assert.deepEqual([reported.length, requests.length], [count, 2]);
  });
});

describe('wipCountsByProject', () => {
  const wip = {
    a: { status: 'wip', projectKey: 'work/one', machine: 'desk' },
    b: { status: 'wip', projectKey: 'work/one', machine: 'laptop' },
    c: { status: 'wip', projectKey: 'work/two', machine: 'laptop' },
    d: { status: 'wip', projectKey: null, machine: null }
  };

  it('counts the marks in each project, leaving out sessions of no known project', () => {
    assert.deepEqual(wipCountsByProject(wip, null), { 'work/one': 2, 'work/two': 1 });
    assert.deepEqual(wipCountsByProject({}, null), {});
  });

  it('counts one machine when one is given', () => {
    assert.deepEqual(wipCountsByProject(wip, 'laptop'), { 'work/one': 1, 'work/two': 1 });
    assert.deepEqual(wipCountsByProject(wip, 'elsewhere'), {});
  });
});

describe('WIP marks that could not be loaded', () => {
  it('count in no project', () => {
    assert.deepEqual(wipCountsByProject(null, null), {});
    assert.deepEqual(wipCountsByProject(null, 'laptop'), {});
  });

  it('have a dash for their total, which is left out only when it is zero', () => {
    assert.equal(wipTotalText(null), ' (—)');
    assert.equal(wipTotalText({}), '');
    assert.equal(wipTotalText({ a: { status: 'wip' }, b: { status: 'wip' } }), ' (2)');
  });
});

describe('measuredText', () => {
  const dollars = (n) => `$${n.toFixed(2)}`;

  it('is empty for a value the row does not have', () => {
    const historyOnly = { sessionId: 'a', summary: 'typed once' };
    assert.equal(measuredText(historyOnly.totalCost, dollars), '');
  });

  it('formats a value the row has, zero included', () => {
    assert.equal(measuredText(1.5, dollars), '$1.50');
    assert.equal(measuredText(0, dollars), '$0.00');
  });
});
