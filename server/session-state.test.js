const { describe, it, beforeEach, afterEach, mock } = require('node:test');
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

  // Ids come from the URL, so they may name something every plain object inherits
  for (const id of ['__proto__', 'constructor']) {
    it(`treats ${id} as an ordinary session id`, () => {
      assert.equal(sessionState.getStatus(id), null);

      sessionState.setSummary(id, 'Edited');
      sessionState.setStatus(id, 'wip', 'n');

      assert.equal(Object.prototype.summary, undefined);
      assert.equal(Object.prototype.status, undefined);
      assert.equal(sessionState.getStatus('s1'), null);
      sessionState.load(statePath);
      assert.equal(sessionState.getSummary(id), 'Edited');
      assert.deepEqual(Object.keys(sessionState.getWipSessions()), [id]);
    });
  }

  it('survives a reload', () => {
    sessionState.setSummary('s1', 'Edited');
    sessionState.setStatus('s1', 'wip');
    sessionState.setStatus('s1', null);
    sessionState.load(statePath);

    assert.equal(sessionState.getSummary('s1'), 'Edited');
  });

  const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('session-state.json.corrupt-'));

  for (const [name, content] of [
    ['is cut off', '{"sessions": {"s1": {"status": "wip"'],
    ['is empty', ''],
    ['holds null', 'null'],
    ['has no sessions object', '{}'],
    ['lists its sessions in an array', '{"sessions": []}']
  ]) {
    it(`sets aside a state file that ${name}, so a save cannot erase it`, () => {
      fs.writeFileSync(statePath, content);
      const log = mock.method(console, 'warn', () => {});
      try {
        sessionState.load(statePath);
        sessionState.setStatus('s2', 'wip');

        const [backup, ...others] = backups();
        assert.deepEqual(others, []);
        assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), content);
        assert.deepEqual(log.mock.calls.map((c) => c.arguments),
          [[`session-state: ${statePath} is corrupt, moved to ${path.join(dir, backup)}`]]);
        assert.deepEqual(Object.keys(sessionState.getWipSessions()), ['s2']);
      } finally {
        log.mock.restore();
      }
    });
  }

  for (const [name, entry] of [
    ['null', null], ['text', 'wip'], ['a list', ['wip']], ['one with a summary that is not text', { status: 'wip', summary: {} }],
    ['one with a status that is not text', { status: true }]
  ]) {
    it(`leaves out an entry that is ${name}, keeping the others and a copy of the file`, () => {
      const content = JSON.stringify({ sessions: { bad: entry, s1: { status: 'wip', note: 'n', summary: null } } });
      fs.writeFileSync(statePath, content);
      const log = mock.method(console, 'warn', () => {});
      try {
        sessionState.load(statePath);

        assert.deepEqual(sessionState.getWipSessions(), { s1: { status: 'wip', note: 'n', summary: null } });
        const [backup] = backups();
        assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), content);
        // The next start finds nothing to set aside
        sessionState.load(statePath);
        assert.deepEqual(Object.keys(sessionState.get().sessions), ['s1']);
        assert.deepEqual(backups(), [backup]);
        assert.deepEqual(log.mock.calls.map((c) => c.arguments),
          [[`session-state: ${statePath} has 1 malformed entry, left out; moved to ${path.join(dir, backup)}`]]);
      } finally {
        log.mock.restore();
      }
    });
  }

  for (const [name, content, kept] of [
    ['with a malformed entry', '{"sessions":{"bad":null,"s1":{"status":"wip"}}}', ['s1', 's2']],
    ['that is corrupt', '{"sessions":', ['s2']]
  ]) {
    it(`keeps the link to a symlinked state file ${name}`, () => {
      const target = path.join(dir, 'elsewhere', 'state.json');
      fs.mkdirSync(path.dirname(target));
      fs.writeFileSync(target, content);
      fs.symlinkSync(target, statePath);
      const log = mock.method(console, 'warn', () => {});
      try {
        sessionState.load(statePath);
        sessionState.setStatus('s2', 'wip');
      } finally {
        log.mock.restore();
      }

      assert.equal(fs.lstatSync(statePath).isSymbolicLink(), true);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(target, 'utf8')).sessions), kept);
      const [backup, ...others] = fs.readdirSync(path.dirname(target)).filter((f) => f !== 'state.json');
      assert.deepEqual(others, []);
      assert.match(backup, /^state\.json\.corrupt-\d+$/);
      assert.equal(fs.readFileSync(path.join(dir, 'elsewhere', backup), 'utf8'), content);
      assert.equal(log.mock.callCount(), 1);
    });
  }

  it('throws on a state file it cannot read, rather than treating it as empty', () => {
    fs.mkdirSync(statePath);

    assert.throws(() => sessionState.load(statePath), { code: 'EISDIR' });
  });

  it('leaves the saved state whole when a write fails part way', () => {
    sessionState.setSummary('s1', 'Edited');
    const writeFile = fs.writeFileSync;
    // A full disk: part of the data is written, then the write fails
    const write = mock.method(fs, 'writeFileSync', (file, data) => {
      writeFile(file, data.slice(0, 10));
      throw new Error('ENOSPC');
    });
    try {
      assert.throws(() => sessionState.setSummary('s2', 'More'), /ENOSPC/);
    } finally {
      write.mock.restore();
    }
    sessionState.load(statePath);

    assert.equal(sessionState.getSummary('s1'), 'Edited');
  });

  /** Runs `change`, which must fail because nothing can be written. */
  function failToSave(change) {
    const write = mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC'); });
    try {
      assert.throws(change, /ENOSPC/);
    } finally {
      write.mock.restore();
    }
  }

  for (const [name, change] of [
    ['marks a session', () => sessionState.setStatus('new', 'wip')],
    ['changes a mark', () => sessionState.setStatus('marked', 'complete')],
    ['removes a mark', () => sessionState.setStatus('marked', null)],
    ['removes a mark beside a summary', () => sessionState.setStatus('both', null)],
    ['adds the first summary of a session', () => sessionState.setSummary('new', 'More')],
    ['adds a summary to a mark', () => sessionState.setSummary('marked', 'More')],
    ['changes a summary', () => sessionState.setSummary('both', 'More')]
  ]) {
    it(`keeps the state as it was when a save that ${name} fails`, () => {
      sessionState.setStatus('marked', 'wip', 'n');
      sessionState.setStatus('both', 'wip', 'n');
      sessionState.setSummary('both', 'Edited');
      const before = structuredClone({ ...sessionState.get().sessions });

      failToSave(change);

      assert.deepEqual({ ...sessionState.get().sessions }, before);
    });
  }

  it('keeps the state and the file as they were when a load cannot save without the malformed entries', () => {
    sessionState.setStatus('s1', 'wip');
    const content = JSON.stringify({ sessions: { bad: null, s2: { status: 'wip' } } });
    fs.writeFileSync(statePath, content);
    const log = mock.method(console, 'warn', () => {});
    try {
      failToSave(() => sessionState.load(statePath));

      assert.deepEqual(Object.keys(sessionState.get().sessions), ['s1']);
      assert.equal(fs.readFileSync(statePath, 'utf8'), content);
      assert.deepEqual(backups(), []);
      assert.equal(log.mock.callCount(), 0);
    } finally {
      log.mock.restore();
    }
  });
});
