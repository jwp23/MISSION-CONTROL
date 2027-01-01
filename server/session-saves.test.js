const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getJson, scratchServer, startServer, stopServer } = require('./test-server');

let saveSessionField, saveFailureText, withSaveResult;
before(async () => {
  ({ saveSessionField, saveFailureText, withSaveResult } = await import('../public/session-saves.mjs'));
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
