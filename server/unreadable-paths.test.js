const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { trackUnreadable } = require('./unreadable-paths');

describe('tracking of unreadable paths', () => {
  let root, locked, errors;

  const denied = (code = 'EACCES') => Object.assign(new Error(`${code}: not allowed`), { code });
  const logged = () => errors.mock.calls.map((call) => call.arguments.join(' '));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-unreadable-'));
    locked = path.join(root, 'locked');
    fs.mkdirSync(path.join(locked, 'inner'), { recursive: true });
    fs.chmodSync(locked, 0);
    errors = mock.method(console, 'error', () => {});
  });

  afterEach(() => {
    mock.restoreAll();
    fs.chmodSync(locked, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('names a path once, logging one line', () => {
    const unreadable = trackUnreadable();
    const file = path.join(root, 'a.jsonl');

    for (const code of ['EACCES', 'EPERM']) assert.equal(unreadable.note(file, denied(code)), true);

    assert.deepEqual(unreadable.paths(), [file]);
    assert.deepEqual(logged(), [`Error reading ${file}: EACCES: not allowed`]);
  });

  it('names the outermost folder that may not be entered', () => {
    const unreadable = trackUnreadable();

    unreadable.note(path.join(locked, 'inner', 'a.jsonl'), denied());
    unreadable.note(path.join(locked, 'other.jsonl'), denied());

    assert.deepEqual(unreadable.paths(), [locked]);
    assert.equal(logged().length, 1);
  });

  it('leaves other errors to the caller', () => {
    const unreadable = trackUnreadable();

    assert.equal(unreadable.note(path.join(root, 'a.jsonl'), denied('EIO')), false);

    assert.deepEqual([unreadable.paths(), logged()], [[], []]);
  });

  it('hides what is at and under a path, and nothing beside it', () => {
    const unreadable = trackUnreadable();
    unreadable.note(path.join(locked, 'inner'), denied());

    for (const name of ['locked', 'locked/inner', 'locked/other/a.jsonl']) assert.equal(unreadable.hides(path.join(root, name)), true, name);
    for (const name of ['', 'locked-too/a.jsonl', 'a.jsonl']) assert.equal(unreadable.hides(path.join(root, name)), false, name);
  });

  it('hides the folder a file describes', () => {
    const unreadable = trackUnreadable();
    const file = path.join(root, 'org', 'local_1.json');

    unreadable.note(file, denied(), path.dirname(file));

    assert.deepEqual(unreadable.paths(), [file]);
    assert.equal(unreadable.hides(path.join(root, 'org', '1', 'a.jsonl')), true);
    assert.equal(unreadable.hides(path.join(root, 'other', 'a.jsonl')), false);
  });
});
