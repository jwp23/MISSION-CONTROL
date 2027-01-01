const { once } = require('node:events');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');

const { openIndex, getMeta, setMeta, transaction, savepoint, currentCodeFingerprint } = require('./session-index');

describe('session index file', () => {
  let dir, file, warn, open;

  const openAt = (options) => {
    const index = openIndex({ path: file, codeFingerprint: 'v1', ...options });
    open.push(index);
    return index;
  };
  const close = (index) => {
    open.splice(open.indexOf(index), 1);
    index.close();
  };
  const addFile = (db, filePath) => db.prepare(
    "INSERT INTO files (path, kind, mtime_ms, size) VALUES (?, 'claude', 1, 100)").run(filePath);
  const paths = (db) => db.prepare('SELECT path FROM files ORDER BY path').all().map((row) => row.path);
  const logged = () => warn.mock.calls.map((call) => call.arguments.join(' '));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-index-'));
    file = path.join(dir, 'session-index.db');
    open = [];
    warn = mock.method(console, 'warn', () => {});
  });

  afterEach(() => {
    for (const index of open) index.close();
    mock.restoreAll();
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a new file, readable only by its owner, in WAL mode', () => {
    const index = openAt();

    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(index.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(index.db.prepare('PRAGMA synchronous').get().synchronous, 1); // NORMAL
    assert.equal(index.isEmpty, true);
    assert.deepEqual(logged(), []);
  });

  it('keeps the files SQLite adds beside it readable only by its owner', () => {
    addFile(openAt().db, '/a.jsonl');

    for (const suffix of ['-wal', '-shm']) assert.equal(fs.statSync(file + suffix).mode & 0o777, 0o600, suffix);
  });

  it('creates every table', () => {
    const { db } = openAt();

    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    assert.deepEqual(tables.map((t) => t.name),
      ['dirty_sessions', 'files', 'history', 'messages', 'meta', 'session_models', 'sessions']);
  });

  it('keeps data when reopened', () => {
    const first = openAt();
    addFile(first.db, '/a.jsonl');
    setMeta(first.db, 'history', 'one');
    setMeta(first.db, 'history', 'two');
    close(first);

    const second = openAt();

    assert.equal(second.isEmpty, false);
    assert.deepEqual(paths(second.db), ['/a.jsonl']);
    assert.equal(getMeta(second.db, 'history'), 'two');
    assert.equal(getMeta(second.db, 'absent'), null);
    assert.deepEqual(logged(), []);
  });

  it('empties the index when the code fingerprint differs', () => {
    const first = openAt();
    addFile(first.db, '/a.jsonl');
    close(first);

    const second = openAt({ codeFingerprint: 'v2' });

    assert.equal(second.isEmpty, true);
    assert.deepEqual(paths(second.db), []);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /different code.*rebuilding/);
  });

  it('replaces a database that is not an index', () => {
    const other = new DatabaseSync(file);
    other.exec('CREATE TABLE something (x)');
    other.close();

    const index = openAt();

    assert.deepEqual(paths(index.db), []);
    assert.equal(logged().length, 1);
  });

  it('replaces a file that is not a database, logging one line', () => {
    fs.writeFileSync(file, crypto.randomBytes(8192));

    const index = openAt();
    addFile(index.db, '/a.jsonl');
    close(index);

    assert.deepEqual(paths(openAt().db), ['/a.jsonl']);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /rebuilding/);
  });

  it('leaves no journal of the file it replaces', () => {
    fs.writeFileSync(file, crypto.randomBytes(8192));
    fs.writeFileSync(`${file}-journal`, 'of the old file');

    openAt();

    assert.equal(fs.existsSync(`${file}-journal`), false);
    assert.equal(logged().length, 1);
  });

  it('works in memory when a folder is in its place, which it leaves alone', () => {
    fs.mkdirSync(file, { mode: 0o755 });
    const { mode } = fs.statSync(file);

    const index = openAt();

    assert.equal(index.db.location(), null);
    assert.equal(fs.statSync(file).mode, mode);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /memory/);
  });

  it('replaces a database with damaged pages, logging one line', () => {
    const first = openAt();
    for (let i = 0; i < 500; i++) addFile(first.db, `/${'x'.repeat(100)}${i}.jsonl`);
    close(first);
    const bytes = fs.readFileSync(file);
    bytes.fill(0xff, 4096);
    fs.writeFileSync(file, bytes);

    const index = openAt();

    assert.deepEqual(paths(index.db), []);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /rebuilding/);
  });

  it('leaves a busy index alone and works in memory instead', () => {
    const first = openAt();
    addFile(first.db, '/a.jsonl');
    close(first);
    const holder = new DatabaseSync(file);
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM dirty_sessions');
    const inode = fs.statSync(file).ino;

    const second = openAt();

    addFile(second.db, '/b.jsonl');
    assert.deepEqual(paths(second.db), ['/b.jsonl']);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /locked.*memory/);
    holder.exec('COMMIT');
    holder.close();
    assert.equal(fs.statSync(file).ino, inode);
    assert.deepEqual(paths(openAt().db), ['/a.jsonl']);
  });

  it('waits for another server that is creating the file', async () => {
    // While a file is not in WAL mode yet, the busy timeout does not cover the switch to it
    const other = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const db = new (require('node:sqlite').DatabaseSync)(workerData);
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      db.exec('COMMIT');
      db.close();
    `, { eval: true, workerData: file });
    const ended = once(other, 'exit');
    await once(other, 'message');

    const index = openAt();
    await ended;

    assert.deepEqual(logged(), []);
    assert.equal(index.db.location(), file);
  });

  it('replaces an index whose tables are not as expected', () => {
    const first = openAt();
    first.db.exec('DROP TABLE files');
    close(first);

    const index = openAt();

    assert.equal(index.isEmpty, true);
    assert.equal(index.db.location(), file);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /no such table.*rebuilding/);
  });

  it('replaces an index in a file format that SQLite does not support', () => {
    const first = openAt();
    addFile(first.db, '/a.jsonl');
    close(first);
    const bytes = fs.readFileSync(file);
    bytes.writeUInt32BE(99, 44); // the schema format number, of which SQLite knows 1 to 4
    fs.writeFileSync(file, bytes);

    const index = openAt();

    assert.deepEqual(paths(index.db), []);
    assert.equal(index.db.location(), file);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /unsupported file format.*rebuilding/);
  });

  it('opens an index that another handle is writing to', () => {
    const first = openAt();
    addFile(first.db, '/a.jsonl');

    const second = transaction(first.db, () => {
      addFile(first.db, '/b.jsonl');
      return openAt();
    });

    assert.deepEqual(paths(second.db), ['/a.jsonl', '/b.jsonl']);
    assert.deepEqual(logged(), []);
  });

  it('gives a working in-memory index when the directory is read-only', () => {
    fs.chmodSync(dir, 0o500);

    const index = openAt();
    addFile(index.db, '/a.jsonl');

    assert.deepEqual(paths(index.db), ['/a.jsonl']);
    assert.equal(fs.existsSync(file), false);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /memory/);
  });

  it('keeps a damaged file it cannot delete and works in memory, logging one line', () => {
    const bytes = crypto.randomBytes(8192);
    fs.writeFileSync(file, bytes);
    fs.chmodSync(dir, 0o500);

    const index = openAt();

    assert.deepEqual(paths(index.db), []);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /memory/);
  });

  it('accepts an in-memory path', () => {
    file = ':memory:';

    const index = openAt();

    assert.equal(index.isEmpty, true);
    assert.equal(fs.existsSync(':memory:'), false);
    assert.deepEqual(logged(), []);
  });

  it('lets two open handles write in turn', () => {
    const first = openAt();
    const second = openAt();

    transaction(first.db, () => addFile(first.db, '/a.jsonl'));
    transaction(second.db, () => addFile(second.db, '/b.jsonl'));
    transaction(first.db, () => addFile(first.db, '/c.jsonl'));

    assert.deepEqual(paths(second.db), ['/a.jsonl', '/b.jsonl', '/c.jsonl']);
  });

  it('holds the write lock from the start of a transaction', () => {
    const first = openAt();
    const second = openAt();
    second.db.exec('PRAGMA busy_timeout = 0');

    transaction(first.db, () => {
      assert.throws(() => addFile(second.db, '/b.jsonl'), /locked/);
    });
  });

  it('rolls a failed transaction back', () => {
    const { db } = openAt();

    assert.throws(() => transaction(db, () => {
      addFile(db, '/a.jsonl');
      throw new Error('boom');
    }), /boom/);

    assert.deepEqual(paths(db), []);
    assert.equal(db.isTransaction, false);
  });

  it('undoes only the failed part of a transaction', () => {
    const { db } = openAt();

    transaction(db, () => {
      addFile(db, '/a.jsonl');
      assert.throws(() => savepoint(db, () => {
        addFile(db, '/b.jsonl');
        throw new Error('boom');
      }), /boom/);
      assert.equal(savepoint(db, () => {
        addFile(db, '/c.jsonl');
        return 'done';
      }), 'done');
    });

    assert.deepEqual(paths(db), ['/a.jsonl', '/c.jsonl']);
  });

  it('fingerprints the content of the code that exists', () => {
    fs.writeFileSync(path.join(dir, 'parser.js'), 'a');
    const before = currentCodeFingerprint(dir);
    assert.match(before, /^[0-9a-f]{64}$/);
    assert.equal(currentCodeFingerprint(dir), before);

    fs.writeFileSync(path.join(dir, 'parser.js'), 'b');
    const edited = currentCodeFingerprint(dir);
    assert.notEqual(edited, before);

    const seen = new Set([edited]);
    for (const name of ['index-derive.js', 'parse-pool.js', 'parse-worker.js', 'pricing.js']) {
      fs.writeFileSync(path.join(dir, name), 'c');
      seen.add(currentCodeFingerprint(dir));
    }
    assert.equal(seen.size, 5);
  });
});
