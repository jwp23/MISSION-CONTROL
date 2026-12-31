/** Test support: indexes of the tree in transcript-tree.js, and what they hold. */

const { beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { openIndex, getMeta } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const { LOCAL, createTree, removeTree, machineDir, write, sourcesOnDisk } = require('./transcript-tree');

/** Everything an index holds, with file ids, which depend on its past, replaced by paths. */
function content({ db }) {
  const all = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  const files = all('SELECT * FROM files ORDER BY path');
  const paths = new Map(files.map((file) => [file.id, file.path]));
  const byPath = (key) => (a, b) => (a[key] < b[key] ? -1 : Number(a[key] > b[key]));
  return {
    files: files.map(({ id, ...file }) => file),
    messages: all('SELECT * FROM messages ORDER BY rowid')
      .map((row) => ({ ...row, file_id: paths.get(row.file_id), key: row.key.replace(/^#\d+/, '#') }))
      .sort(byPath('file_id')),
    sessions: all('SELECT * FROM sessions ORDER BY path')
      .map(({ id, ...row }) => ({ ...row, shadowed_by: row.shadowed_by && paths.get(row.shadowed_by) })),
    models: all('SELECT * FROM session_models ORDER BY model')
      .map((row) => ({ ...row, session: paths.get(row.session) })).sort(byPath('session')),
    history: all('SELECT * FROM history ORDER BY machine, session_id'),
    dirty: all('SELECT * FROM dirty_sessions'),
    // Its machines are in the order they were first seen
    historyVersions: JSON.parse(getMeta(db, 'historyVersions') ?? '[]').sort(),
    meta: all("SELECT * FROM meta WHERE key <> 'historyVersions' ORDER BY key")
  };
}

const rowOf = ({ db }, file) => db.prepare('SELECT * FROM sessions WHERE path = ?').get(file);

function appendLine(file, line) {
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}

function writeHistory(entries, machine = LOCAL) {
  write(path.join(machineDir(machine), 'history.jsonl'),
    entries.map(([sessionId, display]) => ({ sessionId, display, timestamp: 1, project: '/home/joe/work/app' })), entries.length);
}

const refresh = (index, { localMachine = LOCAL, ...options } = {}) =>
  refreshIndex(index, { sources: sourcesOnDisk({ localMachine }), localMachine, ...options });

/**
 * Give each test of the calling file an empty tree, and close the indexes it
 * opens. `logged` gives the errors logged, which are kept off the console.
 */
function setUpIndexes() {
  let open, errors;

  beforeEach(() => {
    createTree();
    open = [];
    errors = mock.method(console, 'error', () => {});
  });

  afterEach(() => {
    for (const index of open) index.close();
    mock.restoreAll();
    delete config.get().pricing;
    removeTree();
  });

  function openAt(file = ':memory:') {
    const index = openIndex({ path: file, codeFingerprint: 'test' });
    open.push(index);
    return index;
  }

  function closeIndex(index) {
    open.splice(open.indexOf(index), 1);
    index.close();
  }

  /** An index of the tree as it is now, built in one go. */
  async function builtIndex(options) {
    const index = openAt();
    await refresh(index, options);
    return index;
  }

  async function assertLikeNewBuild(index, options) {
    assert.deepEqual(content(index), content(await builtIndex(options)));
  }

  const logged = () => errors.mock.calls.map((call) => call.arguments.join(' '));

  return { openAt, closeIndex, builtIndex, assertLikeNewBuild, logged };
}

module.exports = { content, rowOf, appendLine, writeHistory, refresh, setUpIndexes };
