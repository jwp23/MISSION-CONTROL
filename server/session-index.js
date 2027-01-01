/**
 * The session index: a disposable SQLite copy of what the transcripts say
 * (ADR-004). Anything wrong with the file is answered by building it again, and
 * a file that cannot be used at all by keeping the index in memory, so opening
 * it never stops the server.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const INDEX_PATH = path.join(__dirname, '..', 'session-index.db');
const MEMORY = ':memory:';
const BUSY_TIMEOUT_MS = 5000;
const WAL_RETRY_LIMIT_MS = 1000;
const WAL_RETRY_PAUSE_MS = 10;
// Pages in the write-ahead log at which SQLite copies them to the database
const CHECKPOINT_PAGES = 1000;
const BUILD_CHECKPOINT_PAGES = 50_000;
const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_TOOBIG = 18;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISMATCH = 20;
const SQLITE_NOTADB = 26;

// The code that decides what the index holds
const CODE_FILES = ['parser.js', 'cost.js', 'pricing.js', 'message-tally.js', 'project-key.js',
  'scanner.js', 'unreadable-paths.js', 'parse-pool.js', 'parse-worker.js', 'session-index.js', 'index-refresh.js', 'index-derive.js'];

// files and messages are the parsed facts; queries read only sessions,
// session_models and history, which are derived from them or from history.jsonl
const SCHEMA = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    parent_path TEXT,            -- main transcript of a subagent file
    main_path TEXT NOT NULL AS (coalesce(parent_path, path)),
    machine TEXT,
    kind TEXT NOT NULL,          -- kind of source
    encoded_path TEXT,           -- project folder name under the source
    cowork_title TEXT,
    cowork_folder TEXT,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    session_id TEXT,
    session_name TEXT,
    cwd TEXT,
    first_ts INTEGER,
    last_ts INTEGER,
    summary TEXT,
    user_messages INTEGER,
    duration_ms INTEGER,
    models TEXT,                 -- JSON array
    parsed_ok INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX files_session ON files (session_id);
  CREATE INDEX files_main ON files (main_path);

  CREATE TABLE messages (
    file_id INTEGER NOT NULL,
    key TEXT NOT NULL,           -- '#<file id>.<position>' for a message without an id
    model TEXT NOT NULL,
    ts INTEGER,
    synthetic INTEGER NOT NULL,
    tool_calls INTEGER NOT NULL,
    input INTEGER,               -- token counts and cost are NULL without usage
    output INTEGER,
    cache_read INTEGER,
    cache_write INTEGER,
    cache_write_1h INTEGER,
    cost REAL,
    PRIMARY KEY (file_id, key)
  );                             -- index-refresh.js adds an index on key after the first build

  -- Main transcripts whose session row must be rebuilt
  CREATE TABLE dirty_sessions (path TEXT PRIMARY KEY);

  -- One row per main transcript, winners and copies alike
  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,      -- files.id of the main transcript
    path TEXT NOT NULL UNIQUE,
    session_id TEXT,
    machine TEXT,
    source TEXT,
    encoded_path TEXT,
    session_name TEXT,
    summary TEXT,
    cwd TEXT,
    project_key TEXT,
    project_name TEXT,
    first_ts INTEGER,
    last_ts INTEGER,
    models TEXT NOT NULL,        -- JSON array, in the order first used
    primary_model TEXT NOT NULL,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    input INTEGER NOT NULL,      -- totals include subagents, except duration_ms
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cost REAL NOT NULL,
    duration_ms INTEGER NOT NULL,
    turn_count INTEGER NOT NULL,
    tool_calls INTEGER NOT NULL,
    message_count INTEGER NOT NULL,
    subagent_count INTEGER,      -- NULL without subagents, as is their duration
    subagent_duration_ms INTEGER,
    shadowed_by INTEGER          -- sessions.id of the winner, for a losing copy
  );
  CREATE INDEX sessions_session ON sessions (session_id);

  -- A model has token totals if any is non-zero, and a subagent count of its own
  CREATE TABLE session_models (
    session INTEGER NOT NULL,    -- sessions.id
    model TEXT NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    sub_input INTEGER NOT NULL DEFAULT 0,
    sub_output INTEGER NOT NULL DEFAULT 0,
    sub_cache_read INTEGER NOT NULL DEFAULT 0,
    sub_cache_write INTEGER NOT NULL DEFAULT 0,
    sub_cost REAL NOT NULL DEFAULT 0,
    sub_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session, model)
  );

  CREATE TABLE history (
    session_id TEXT NOT NULL,
    machine TEXT,
    display TEXT NOT NULL,
    ts INTEGER,
    project TEXT NOT NULL
  );
  CREATE INDEX history_session ON history (session_id);
`;

/** The file is a database, but not one this code can carry on with. */
class UnusableIndexError extends Error {}

/** A hash of the source files that decide the index's content. */
function currentCodeFingerprint(dir = __dirname) {
  const hash = crypto.createHash('sha256');
  for (const name of CODE_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) hash.update(`${name}\0`).update(fs.readFileSync(file)).update('\0');
  }
  return hash.digest('hex');
}

function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

/**
 * Run synchronous writes as one transaction. The write lock is taken at the
 * start, where the busy timeout waits for it; a transaction that reads first
 * and writes later fails at once if another writer got in between.
 */
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // SQLite has already rolled back after some errors
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** Run writes as one step of the caller's transaction, which can go on without them if they fail. */
function savepoint(db, work) {
  db.exec('SAVEPOINT step');
  try {
    const result = work();
    db.exec('RELEASE step');
    return result;
  } catch (err) {
    // Some errors end the whole transaction
    if (db.isTransaction) db.exec('ROLLBACK TO step; RELEASE step');
    throw err;
  }
}

/**
 * Whether an error is due to the values being written rather than the state of
 * the database: node:sqlite refused one, or SQLite did.
 */
function isDataError(err) {
  return err instanceof TypeError || err instanceof RangeError
    || [SQLITE_TOOBIG, SQLITE_CONSTRAINT, SQLITE_MISMATCH].includes(primaryCode(err));
}

/**
 * Run a job that fills the index with few checkpoints, which takes about 3 s off
 * a first build of 27,500 files. The log grows to about 200 MB on the way, and
 * would stay that large while the server runs, so it is emptied at the end,
 * unless another server is using it: waiting for that would block this one.
 */
async function withFewCheckpoints(db, job) {
  db.exec(`PRAGMA wal_autocheckpoint = ${BUILD_CHECKPOINT_PAGES}`);
  try {
    return await job();
  } finally {
    db.exec(`PRAGMA wal_autocheckpoint = ${CHECKPOINT_PAGES}`);
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

function hasTable(db, name = null) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = coalesce(?, name)")
    .get(name) !== undefined;
}

/** Create the tables in an empty database; refuse one that other code filled. */
function prepareSchema(db, codeFingerprint) {
  if (!hasTable(db)) {
    transaction(db, () => {
      // Another server may have created them while this one waited for the lock
      if (hasTable(db)) return;
      db.exec(SCHEMA);
      setMeta(db, 'codeFingerprint', codeFingerprint);
    });
  }
  if (!hasTable(db, 'meta') || getMeta(db, 'codeFingerprint') !== codeFingerprint) {
    throw new UnusableIndexError('was built by different code');
  }
}

// The low byte of an extended result code is the primary code
const primaryCode = (err) => err.errcode & 0xff;

/**
 * Switching a file to WAL mode fails at once if another server holds it, since
 * the busy timeout does not apply, so waiting for one that is creating the file
 * is done here.
 */
function useWriteAheadLog(db) {
  const deadline = Date.now() + WAL_RETRY_LIMIT_MS;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (err) {
      if (primaryCode(err) !== SQLITE_BUSY || Date.now() >= deadline) throw err;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_RETRY_PAUSE_MS);
  }
}

/** Open a database as an index. `isEmpty` says it holds no files yet. */
function connect(indexPath, codeFingerprint) {
  const db = new DatabaseSync(indexPath, { timeout: BUSY_TIMEOUT_MS });
  try {
    useWriteAheadLog(db);
    // A power cut can lose the last commits, which a refresh makes good, but not damage the file
    db.exec('PRAGMA synchronous = NORMAL');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
      throw new UnusableIndexError('failed its integrity check');
    }
    prepareSchema(db, codeFingerprint);
    return { db, isEmpty: db.prepare('SELECT 1 FROM files LIMIT 1').get() === undefined };
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Whether the file itself is at fault. A busy or locked index is not. The
 * statements of connect are correct, so a plain SQLITE_ERROR from one of them
 * means a missing table or a file format that SQLite does not support.
 */
function isUnusable(err) {
  return err instanceof UnusableIndexError
    || [SQLITE_ERROR, SQLITE_CORRUPT, SQLITE_NOTADB].includes(primaryCode(err));
}

/**
 * Create a missing file, and keep it readable by its owner only; SQLite gives
 * the -wal and -shm files the same mode. An existing file is not opened here:
 * closing any descriptor of it would drop the locks this process holds on it.
 */
function makePrivate(indexPath) {
  try {
    fs.closeSync(fs.openSync(indexPath, 'wx', 0o600));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  // A folder in its place would no longer be possible to enter
  if (fs.statSync(indexPath).isFile()) fs.chmodSync(indexPath, 0o600);
}

function openFile(indexPath, codeFingerprint) {
  makePrivate(indexPath);
  try {
    return connect(indexPath, codeFingerprint);
  } catch (err) {
    if (!isUnusable(err)) throw err;
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(indexPath + suffix, { force: true });
    console.warn(`session-index: ${indexPath} is unusable (${err.message}), rebuilding it`);
    makePrivate(indexPath);
    return connect(indexPath, codeFingerprint);
  }
}

function openDatabase(indexPath, codeFingerprint) {
  if (indexPath === MEMORY) return connect(MEMORY, codeFingerprint);
  try {
    return openFile(indexPath, codeFingerprint);
  } catch (err) {
    console.warn(`session-index: cannot use ${indexPath} (${err.message}), keeping the index in memory`);
    return connect(MEMORY, codeFingerprint);
  }
}

/** Open the index, building its tables as needed. `isEmpty` says it holds no files yet. */
function openIndex({ path: indexPath = INDEX_PATH, codeFingerprint = currentCodeFingerprint() } = {}) {
  const { db, isEmpty } = openDatabase(indexPath, codeFingerprint);
  return { db, isEmpty, close: () => db.close() };
}

module.exports = {
  openIndex, getMeta, setMeta, transaction, savepoint, isDataError, withFewCheckpoints, currentCodeFingerprint
};
