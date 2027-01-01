const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getJson, scratchServer, startServer, stopServer } = require('./test-server');

let saveSessionField, saveFailureText, withSaveResult, createSessionSaves;
before(async () => {
  ({ saveSessionField, saveFailureText, withSaveResult, createSessionSaves } = await import('../public/session-saves.mjs'));
});

describe('saveSessionField', () => {
  let root, port, server, fetchFromPage;

  before(async () => {
    ({ root, port } = await scratchServer());
    server = await startServer(root);
    // In the browser, a path is taken to be on the server the page came from
    const { fetch } = globalThis;
    fetchFromPage = mock.method(globalThis, 'fetch',
      (url, options) => fetch(new URL(url, `http://127.0.0.1:${port}`), options));
  });

  after(async () => {
    fetchFromPage?.mock.restore();
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const saved = () => JSON.parse(fs.readFileSync(path.join(root, 'session-state.json'), 'utf8')).sessions;

  it('saves the status and the summary of a session', async () => {
    await saveSessionField('abc', 'status', 'wip');
    await saveSessionField('abc', 'summary', 'Edited');
    assert.deepEqual([saved().abc.status, saved().abc.summary], ['wip', 'Edited']);

    await saveSessionField('abc', 'status', null);
    assert.deepEqual([saved().abc.status, saved().abc.summary], [undefined, 'Edited']);
  });

  it('saves under the id it is given, whatever characters that has', async () => {
    const id = 'a/b?c#d%20e';
    await saveSessionField(id, 'status', 'wip');
    assert.equal(saved()[id]?.status, 'wip');
    await saveSessionField(id, 'status', null);
  });

  it('rejects with the reason when the server cannot save', async () => {
    const blocked = path.join(root, 'session-state.json.tmp'); // where a save writes first
    fs.mkdirSync(blocked);
    try {
      await assert.rejects(saveSessionField('new', 'status', 'wip'), /^Error: EISDIR/);
      await assert.rejects(saveSessionField('new', 'summary', 'Edited'), /^Error: EISDIR/);
    } finally {
      fs.rmdirSync(blocked);
    }
    assert.deepEqual(await getJson(port, '/api/wip'), {});
  });

  it('rejects when the server refuses the value', async () => {
    await assert.rejects(saveSessionField('new', 'status', 'done'),
      { message: 'Status must be "wip", "complete", or null' });
  });
});

describe('saveFailureText', () => {
  const error = new Error('ENOSPC');

  it('names the session whose status was not saved', () => {
    const text = (session) => saveFailureText({ sessionId: 'abc', ...session }, 'status', 'wip', error);
    assert.equal(text({ sessionName: 'Fix login', summary: 'Look into it' }), 'Status of "Fix login" not saved: ENOSPC');
    assert.equal(text({ sessionName: null, summary: 'Look into it' }), 'Status of "Look into it" not saved: ENOSPC');
    assert.equal(text({ sessionName: null, summary: '' }), 'Status of "abc" not saved: ENOSPC');
  });

  it('gives the summary that was not saved, which the table no longer shows', () => {
    assert.equal(saveFailureText({ sessionId: 'abc', summary: 'Before' }, 'summary', 'After', error),
      'Summary "After" not saved: ENOSPC');
  });
});

describe('withSaveResult', () => {
  const failed = (sessionId, field, text) => ({ sessionId, field, text });
  const both = [failed('a', 'status', 'one'), failed('a', 'summary', 'two')];

  it('adds a failure after those of other saves', () => {
    assert.deepEqual(withSaveResult([], failed('a', 'status', 'one')), [both[0]]);
    assert.deepEqual(withSaveResult([both[0]], both[1]), both);
  });

  it('replaces the failure of the same field of the same session', () => {
    assert.deepEqual(withSaveResult(both, failed('a', 'status', 'again')), [both[1], failed('a', 'status', 'again')]);
  });

  it('drops a failure once the field is saved, and no other', () => {
    assert.deepEqual(withSaveResult(both, failed('a', 'status', null)), [both[1]]);
    assert.deepEqual(withSaveResult(both, failed('b', 'status', null)), both);
  });
});

describe('createSessionSaves', () => {
  let log;
  beforeEach(() => { log = mock.method(console, 'error', () => {}); });
  afterEach(() => { log.mock.restore(); });

  const A = { sessionId: 'a', summary: 'Before' };
  const B = { sessionId: 'b', summary: 'Other' };

  /** Saves whose requests the test answers by hand, and what they put on screen. */
  function savesWithRequests() {
    const requests = [];
    const shown = {};
    let failures = [];
    const saves = createSessionSaves({
      send(sessionId, field, value) {
        const { promise, resolve, reject } = Promise.withResolvers();
        const answered = (settle) => async (answer) => {
          settle(answer);
          await settled();
        };
        requests.push({ sent: [sessionId, field, value], resolve: answered(resolve), reject: answered(reject) });
        return promise;
      },
      onFailures: (next) => { failures = next; }
    });
    const save = async (session, field, value) => {
      saves.save(session, field, value, () => { shown[`${session.sessionId} ${field}`] = value; });
      await settled();
    };
    return { saves, save, requests, shown, texts: () => failures.map((f) => f.text), sent: () => requests.map((r) => r.sent) };
  }
  const settled = () => new Promise(setImmediate);

  it('sends a later save of the same field only once the earlier one is answered', async () => {
    const { save, requests, sent } = savesWithRequests();
    await save(A, 'summary', 'one');
    await save(A, 'summary', 'two');
    await save(A, 'summary', 'three');
    assert.deepEqual(sent(), [['a', 'summary', 'one']]);

    await requests[0].resolve();
    assert.deepEqual(sent().slice(1), [['a', 'summary', 'two']]);
    await requests[1].reject(new Error('ENOSPC'));
    assert.deepEqual(sent().slice(2), [['a', 'summary', 'three']]);
  });

  it('does not hold up another field or another session', async () => {
    const { save, sent } = savesWithRequests();
    await save(A, 'summary', 'one');
    await save(A, 'status', 'wip');
    await save(B, 'summary', 'two');
    assert.deepEqual(sent(), [['a', 'summary', 'one'], ['a', 'status', 'wip'], ['b', 'summary', 'two']]);
  });

  for (const [first, second, value, notices] of [
    ['works', 'works', 'two', []],
    ['works', 'fails', 'one', ['Summary "two" not saved: ENOSPC']],
    ['fails', 'works', 'two', []],
    ['fails', 'fails', undefined, ['Summary "two" not saved: ENOSPC']]
  ]) {
    it(`shows what the server has when a save ${first} and the one made meanwhile ${second}`, async () => {
      const { save, requests, shown, texts } = savesWithRequests();
      const answer = (request, outcome) => (outcome === 'works' ? request.resolve() : request.reject(new Error('ENOSPC')));
      await save(A, 'summary', 'one');
      await save(A, 'summary', 'two');
      await answer(requests[0], first);
      await answer(requests[1], second);

      assert.equal(shown['a summary'], value);
      assert.deepEqual(texts(), notices);
      assert.equal(log.mock.callCount(), [first, second].filter((outcome) => outcome === 'fails').length);
    });
  }

  it('keeps the failures of other fields, until they are dismissed', async () => {
    const { saves, save, requests, texts } = savesWithRequests();
    await save(A, 'status', 'wip');
    await save(B, 'status', 'wip');
    await requests[1].reject(new Error('ENOSPC'));
    await requests[0].resolve();
    assert.deepEqual(texts(), ['Status of "Other" not saved: ENOSPC']);

    saves.dismiss();
    assert.deepEqual(texts(), []);
    await save(A, 'status', null);
    await requests[2].reject(new Error('EIO'));
    assert.deepEqual(texts(), ['Status of "Before" not saved: EIO']);
  });

  it('sends the next save even when showing the earlier one throws', async () => {
    const { saves, save, sent, requests } = savesWithRequests();
    const error = new Error('cannot show it');
    saves.save(A, 'summary', 'one', () => { throw error; });
    await save(A, 'summary', 'two');
    await requests[0].resolve();
    assert.deepEqual(sent().slice(1), [['a', 'summary', 'two']]);
    assert.deepEqual(log.mock.calls.map((c) => c.arguments), [[error]]);
  });
});
