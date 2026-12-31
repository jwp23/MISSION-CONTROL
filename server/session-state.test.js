const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionState = require('./session-state');

describe('session state', () => {
  let dir, statePath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-state-'));
    statePath = path.join(dir, 'session-state.json');
    sessionState.load(statePath);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the summary when a session is marked WIP', () => {
    sessionState.setSummary('s1', 'Edited');
    sessionState.setStatus('s1', 'wip', 'n');

    assert.equal(sessionState.getSummary('s1'), 'Edited');
    assert.equal(sessionState.getStatus('s1').status, 'wip');
    assert.equal(sessionState.getStatus('s1').note, 'n');
  });

  it('keeps the summary when the status changes from WIP to complete', () => {
    sessionState.setStatus('s1', 'wip', 'n');
    sessionState.setSummary('s1', 'Edited');
    sessionState.setStatus('s1', 'complete');

    assert.equal(sessionState.getSummary('s1'), 'Edited');
    assert.equal(sessionState.getStatus('s1').status, 'complete');
    assert.equal(sessionState.getStatus('s1').note, '');
  });

  it('keeps the summary when the status is cleared', () => {
    sessionState.setSummary('s1', 'Edited');
    sessionState.setStatus('s1', 'wip', 'n');
    sessionState.setStatus('s1', null);

    assert.equal(sessionState.getSummary('s1'), 'Edited');
    assert.deepEqual(sessionState.getWipSessions(), {});
    assert.equal(sessionState.getStatus('s1').status, undefined);
    assert.equal(sessionState.getStatus('s1').note, undefined);
  });

  it('removes an entry with no status and no summary', () => {
    sessionState.setStatus('s2', 'wip');

    assert.equal(sessionState.setStatus('s2', null), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), { sessions: {} });
  });

  it('survives a reload', () => {
    sessionState.setSummary('s1', 'Edited');
    sessionState.setStatus('s1', 'wip');
    sessionState.setStatus('s1', null);
    sessionState.load(statePath);

    assert.equal(sessionState.getSummary('s1'), 'Edited');
  });
});
