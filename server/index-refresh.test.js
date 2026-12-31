const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const pricing = require('./pricing');
const { openIndex, getMeta, setMeta } = require('./session-index');
const { deriveSessions } = require('./index-derive');
const { refreshIndex } = require('./index-refresh');
const {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, beside, createTree, removeTree, machineDir, mainPath, subagentPath,
  write, session, subagent, coworkMeta, coworkSession, sourcesOnDisk
} = require('./transcript-tree');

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

const refresh = (index, { localMachine = LOCAL, ...options } = {}) =>
  refreshIndex(index, { sources: sourcesOnDisk({ localMachine }), localMachine, ...options });

/** An index of the tree as it is now, built in one go. */
async function builtIndex(options) {
  const index = openAt();
  await refresh(index, options);
  return index;
}

const logged = () => errors.mock.calls.map((call) => call.arguments.join(' '));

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

async function assertLikeNewBuild(index, options) {
  assert.deepEqual(content(index), content(await builtIndex(options)));
}

const rowOf = ({ db }, file) => db.prepare('SELECT * FROM sessions WHERE path = ?').get(file);

function appendLine(file, line) {
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}

function writeHistory(entries, machine = LOCAL) {
  write(path.join(machineDir(machine), 'history.jsonl'),
    entries.map(([sessionId, display]) => ({ sessionId, display, timestamp: 1, project: '/home/joe/work/app' })), entries.length);
}

describe('refreshing the index', () => {
  it('builds it from nothing, and reads no file again while none changes', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 2)]);
    writeHistory([['a', 'What was typed at the prompt, at some length']]);
    const index = openAt();

    assert.deepEqual(await refresh(index), { parsed: 2, removed: 0, repriced: false, rebuilt: true });
    const built = content(index);
    assert.equal(rowOf(index, a).output, 200);
    assert.equal(rowOf(index, a).summary, 'What was typed at the prompt, at some length');
    assert.ok(index.db.prepare('PRAGMA index_list(messages)').all().some(({ name }) => name === 'messages_key'));

    assert.deepEqual(await refresh(index), { parsed: 0, removed: 0, repriced: false, rebuilt: false });
    assert.deepEqual(content(index), built);
  });

  it('is marked as built even when there are no transcripts', async () => {
    const index = await builtIndex();

    assert.equal(getMeta(index.db, 'built'), '1');
    assert.equal((await refresh(index)).rebuilt, false);
  });

  it('reads only a transcript that grew', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    session('b', [user('b', 1), reply('m1', 1)]);
    const index = await builtIndex();

    appendLine(a, reply('m2', 5, { output: 7 }));

    assert.deepEqual(await refresh(index), { parsed: 1, removed: 0, repriced: false, rebuilt: false });
    assert.equal(rowOf(index, a).output, 107);
    await assertLikeNewBuild(index);
  });

  it('completes a last line that was half written', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const line = JSON.stringify(reply('m2', 5, { output: 7 }));
    fs.appendFileSync(a, line.slice(0, 40));
    const index = await builtIndex();
    assert.equal(rowOf(index, a).output, 100);

    fs.appendFileSync(a, `${line.slice(40)}\n`);

    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 107);
    await assertLikeNewBuild(index);
  });

  it('forgets a deleted main transcript, with its subagents', async () => {
    const shared = reply('m1', 1);
    const a = session('a', [user('a', 0), shared]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 2)]);
    const b = session('b', [user('b', 3), shared]);
    const index = await builtIndex();

    fs.rmSync(a);

    assert.deepEqual(await refresh(index), { parsed: 0, removed: 2, repriced: false, rebuilt: false });
    assert.equal(rowOf(index, a), undefined);
    assert.equal(rowOf(index, b).output, 100);
    await assertLikeNewBuild(index);
  });

  it('forgets a deleted subagent transcript', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const agent = subagent(a, 'agent-1', [user('a', 1), reply('m2', 2)]);
    const index = await builtIndex();

    fs.rmSync(agent);

    assert.equal((await refresh(index)).removed, 1);
    assert.equal(rowOf(index, a).output, 100);
    await assertLikeNewBuild(index);
  });

  it('follows a source that disappears and returns', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines);
    const laptop = session('a', lines, { machine: 'laptop' });
    session('b', [user('b', 2), ...lines], { machine: 'laptop' });
    writeHistory([['b', 'The text typed at the prompt of the laptop']], 'laptop');
    const index = await builtIndex();
    const before = content(index);

    fs.renameSync(machineDir('laptop'), beside('away'));
    assert.equal((await refresh(index)).removed, 2);
    assert.equal(rowOf(index, laptop), undefined);
    assert.equal(rowOf(index, desk).output, 100);
    await assertLikeNewBuild(index);

    fs.renameSync(beside('away'), machineDir('laptop'));
    assert.equal((await refresh(index)).parsed, 2);
    assert.deepEqual(content(index), before);
  });

  it('follows a new local machine name without reading a file', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines);
    const laptop = session('a', lines, { machine: 'laptop' });
    const cowork = coworkSession('aaaaaaaa', { title: 'Notes' }, [user('w', 0)]);
    const index = await builtIndex();
    assert.equal(rowOf(index, laptop).shadowed_by, rowOf(index, desk).id);

    const options = { localMachine: 'laptop' };

    assert.deepEqual(await refresh(index, options), { parsed: 0, removed: 0, repriced: false, rebuilt: true });
    assert.equal(rowOf(index, desk).shadowed_by, rowOf(index, laptop).id);
    assert.equal(rowOf(index, cowork).machine, 'laptop');
    await assertLikeNewBuild(index, options);
  });

  it('re-reads Cowork metadata that changed, and not the transcript', async () => {
    const lines = [user('w', 0), reply('m1', 1)];
    const file = coworkSession('aaaaaaaa', { title: 'Before', userSelectedFolders: ['/Users/joe/notes'] }, lines);
    const index = await builtIndex();

    coworkMeta('aaaaaaaa', { title: 'After', userSelectedFolders: ['/Users/joe/plans'] });

    assert.deepEqual(await refresh(index), { parsed: 0, removed: 0, repriced: false, rebuilt: false });
    const { session_name: name, project_key: project } = rowOf(index, file);
    assert.deepEqual([name, project], ['After', 'plans']);
    await assertLikeNewBuild(index);
  });

  it('keeps a transcript that two metadata files describe as the last one does', async () => {
    coworkSession('aaaaaaaa', { title: 'First' }, [user('w', 0)]);
    fs.writeFileSync(path.join(machineDir('cowork'), 'account', 'org', 'local_other.json'),
      JSON.stringify({ sessionId: 'local_aaaaaaaa-other', title: 'Second' }));
    const index = await builtIndex();
    index.db.exec("UPDATE sessions SET summary = 'untouched'");

    await refresh(index);

    assert.deepEqual(content(index).sessions.map((row) => row.summary), ['untouched']);
  });
});

describe('the sessions of every source', () => {
  const rows = ({ db }) => db.prepare('SELECT * FROM sessions ORDER BY session_id, machine').all();
  const startedIn = (cwd, id) => [{ ...user(id, 0), cwd }, reply(`m-${id}`, 1)];

  it('carry their machine, and one project across machines', async () => {
    session('a', startedIn('/home/u/workspace/app', 'a'), { machine: 'linux-box' });
    session('b', startedIn('/Users/u/workspace/app', 'b'), { machine: 'mac-box' });

    assert.deepEqual(rows(await builtIndex()).map((row) => [row.session_id, row.machine, row.project_key, row.project_name]),
      [['a', 'linux-box', 'workspace/app', 'app'], ['b', 'mac-box', 'workspace/app', 'app']]);
  });

  it('are kept apart when two machines hold the same id', async () => {
    for (const machine of ['m1', 'm2']) session('dup', startedIn('/home/u/p', 'dup'), { machine });

    assert.deepEqual(rows(await builtIndex()).map((row) => [row.session_id, row.machine]), [['dup', 'm1'], ['dup', 'm2']]);
  });

  it('take a summary from the history of their own machine', async () => {
    for (const machine of ['m1', 'm2']) session(machine, [user('hist', 0, 'Short goal')], { machine });
    writeHistory([['hist', 'A much longer summary from history that wins']], 'm1');

    assert.deepEqual(rows(await builtIndex()).map((row) => row.summary), ['A much longer summary from history that wins', 'Short goal']);
  });

  it('are in (temp) when they ran outside a home folder', async () => {
    session('a', startedIn('/tmp/x', 'a'));

    const [row] = rows(await builtIndex());
    assert.deepEqual([row.project_key, row.project_name], ['(temp)', '(temp)']);
  });

  it('include a subagent transcript that grew', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const agent = subagent(a, 'agent-1', [user('a', 1), reply('m2', 2)]);
    const index = await builtIndex();

    appendLine(agent, reply('m3', 3, { output: 7 }));

    assert.equal((await refresh(index)).parsed, 1);
    assert.deepEqual(rows(index).map((row) => row.output), [207]);
    await assertLikeNewBuild(index);
  });

  it('stay in an index while another one reads a single folder', async () => {
    session('a', startedIn('/home/u/p', 'a'));
    session('b', startedIn('/home/u/q', 'b'), { project: '-home-u-q' });
    const index = await builtIndex();
    const before = content(index);

    const other = openAt();
    const [source] = sourcesOnDisk();
    await refreshIndex(other, { sources: [{ ...source, folders: ['-home-u-q'] }] });

    assert.deepEqual(rows(other).map((row) => row.session_id), ['b']);
    assert.deepEqual(content(index), before);
  });
});

describe('Cowork sessions', () => {
  const ID = '2215a08d';
  const lines = [user('run', 0, 'Draft the quarterly report from the attached folder'), reply('m1', 1, { output: 20 })];
  const rows = ({ db }) => db.prepare('SELECT * FROM sessions').all();

  it('have the name and project of their metadata', async () => {
    coworkSession(ID, { title: 'Quarterly report', userSelectedFolders: ['/Users/joe/workspace/reports'] }, lines);

    const [row, ...others] = rows(await builtIndex({ localMachine: null }));

    assert.deepEqual(others, []);
    assert.deepEqual([row.source, row.session_id, row.session_name, row.cwd, row.project_key, row.project_name, row.machine, row.output],
      ['cowork', 'run', 'Quarterly report', '/Users/joe/workspace/reports', 'workspace/reports', 'reports', null, 20]);
  });

  it('are on the machine of their source', async () => {
    coworkSession(ID, { title: 'Named machine', userSelectedFolders: [] }, lines);

    assert.equal(rows(await builtIndex({ localMachine: 'oryxp-9' }))[0].machine, 'oryxp-9');
  });

  it('are read once, and forgotten when their metadata is gone', async () => {
    coworkSession(ID, { title: 'Kept', userSelectedFolders: [] }, lines);
    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);
    assert.equal(rows(index).length, 1);

    fs.rmSync(path.join(machineDir('cowork'), 'account', 'org', `local_${ID}-meta.json`));

    assert.equal((await refresh(index)).removed, 1);
    assert.deepEqual(rows(index), []);
  });

  it('are in (cowork) without an attached folder', async () => {
    coworkSession(ID, { title: 'Scratch', userSelectedFolders: [] }, lines);

    const [row] = rows(await builtIndex());
    assert.deepEqual([row.cwd, row.project_key, row.project_name], [null, '(cowork)', '(cowork)']);
  });

  it('are skipped, logging one line, when their metadata cannot be read', async () => {
    coworkSession(ID, {}, lines);
    fs.writeFileSync(path.join(machineDir('cowork'), 'account', 'org', `local_${ID}-meta.json`), '{not json');

    assert.deepEqual(rows(await builtIndex()), []);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /Skipping Cowork session/);
  });

  it('need a transcript', async () => {
    coworkMeta(ID, { title: 'Gone', userSelectedFolders: [] });

    assert.deepEqual(rows(await builtIndex()), []);
  });

  it('are none when the Cowork folder is missing', async () => {
    const index = openAt();
    await refreshIndex(index, { sources: [{ kind: 'cowork', machine: null, projectsDir: machineDir('cowork') }] });

    assert.deepEqual(rows(index), []);
  });
});

describe('history text', () => {
  const summaries = (index, files) => files.map((file) => rowOf(index, file).summary);
  let historyFile;

  beforeEach(() => {
    historyFile = path.join(machineDir(LOCAL), 'history.jsonl');
  });

  it('reaches the sessions of its machine when it is added, changed or removed', async () => {
    const files = ['a', 'b'].map((id) => session(id, [user(id, 0, 'Short goal')]));
    const elsewhere = session('c', [user('a', 0, 'Short goal')], { machine: 'laptop' });
    const index = await builtIndex();

    writeHistory([['a', 'A longer text for a'], ['a', 'Only the first text of a session counts']]);
    assert.deepEqual(await refresh(index), { parsed: 0, removed: 0, repriced: false, rebuilt: false });
    assert.deepEqual(summaries(index, [...files, elsewhere]), ['A longer text for a', 'Short goal', 'Short goal']);
    await assertLikeNewBuild(index);

    writeHistory([['a', 'Another text for a'], ['b', 'A longer text for b'], ['gone', 'No transcript has this id']]);
    await refresh(index);
    assert.deepEqual(summaries(index, files), ['Another text for a', 'A longer text for b']);
    await assertLikeNewBuild(index);

    fs.rmSync(historyFile);
    await refresh(index);
    assert.deepEqual(summaries(index, files), ['Short goal', 'Short goal']);
    await assertLikeNewBuild(index);
  });

  it('marks only sessions whose text changed', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0, 'Short goal')]));
    writeHistory([['a', 'A longer text for a']]);
    const index = await builtIndex();
    index.db.exec("UPDATE sessions SET summary = 'untouched'");

    writeHistory([['a', 'A longer text for a'], ['b', 'A longer text for b']]);
    await refresh(index);

    assert.deepEqual(summaries(index, [a, b]), ['untouched', 'A longer text for b']);
  });

  it('is left out of a first build while the file cannot be read, and read once it can be', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    writeHistory([['a', 'A longer text for a']]);
    fs.chmodSync(historyFile, 0);

    const index = await builtIndex();
    await refresh(index);

    assert.deepEqual(summaries(index, [a]), ['Short goal']);
    assert.equal(logged().length, 2);
    for (const line of logged()) assert.match(line, /^Error reading .*history\.jsonl: EACCES/);

    fs.chmodSync(historyFile, 0o600);
    await refresh(index);
    assert.deepEqual(summaries(index, [a]), ['A longer text for a']);
    assert.equal(logged().length, 2);
    await assertLikeNewBuild(index);
  });

  /** Ways for a changed history.jsonl to be out of reach. Each returns how to undo it. */
  const obstacles = {
    'may not be opened': ['EACCES', () => {
      fs.chmodSync(historyFile, 0);
      return () => fs.chmodSync(historyFile, 0o600);
    }],
    'is a folder': ['EISDIR', () => {
      fs.renameSync(historyFile, beside('away'));
      fs.mkdirSync(historyFile);
      return () => {
        fs.rmdirSync(historyFile);
        fs.renameSync(beside('away'), historyFile);
      };
    }],
    'is a link to itself': ['ELOOP', () => {
      fs.renameSync(historyFile, beside('away'));
      fs.symlinkSync(historyFile, historyFile);
      return () => {
        fs.unlinkSync(historyFile);
        fs.renameSync(beside('away'), historyFile);
      };
    }],
    'is a link into a folder that may not be entered': ['EACCES', () => {
      fs.mkdirSync(beside('locked'));
      fs.renameSync(historyFile, beside('locked/history.jsonl'));
      fs.symlinkSync(beside('locked/history.jsonl'), historyFile);
      fs.chmodSync(beside('locked'), 0);
      return () => fs.chmodSync(beside('locked'), 0o700);
    }]
  };

  for (const [obstacle, [code, obstruct]] of Object.entries(obstacles)) {
    it(`is kept, and the rest refreshed, while the file ${obstacle}`, async () => {
      const a = session('a', [user('a', 0, 'Short goal'), reply('m1', 1)]);
      const elsewhere = session('b', [user('b', 0, 'Short goal')], { machine: 'laptop' });
      writeHistory([['a', 'A longer text for a'], ['gone', 'No transcript has this id']]);
      const index = await builtIndex();
      const known = content(index).history;

      writeHistory([['a', 'Another, longer text for a']]);
      const restore = obstruct();
      try {
        appendLine(a, reply('m2', 2));
        writeHistory([['b', 'A longer text for b']], 'laptop');
        await refresh(index);
        await refresh(index);

        assert.deepEqual(content(index).history.filter((row) => row.machine === LOCAL), known);
        assert.deepEqual(summaries(index, [a, elsewhere]), ['A longer text for a', 'A longer text for b']);
        assert.equal(rowOf(index, a).output, 200);
        assert.equal(logged().length, 2);
        for (const line of logged()) assert.ok(line.startsWith(`Error reading ${historyFile}: ${code}`), line);
      } finally {
        restore();
      }

      await refresh(index);
      assert.deepEqual(summaries(index, [a]), ['Another, longer text for a']);
      assert.equal(logged().length, 2);
      await assertLikeNewBuild(index);
    });
  }

  it('comes back with a file that vanished after it was examined', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    writeHistory([['a', 'A longer text for a']]);
    const index = await builtIndex();
    writeHistory([['a', 'Another, longer text for a']]);
    const { statSync } = fs;
    const examine = mock.method(fs, 'statSync', (file, options) => {
      const stat = statSync(file, options);
      if (file === historyFile) fs.renameSync(historyFile, beside('away'));
      return stat;
    });

    await refresh(index);
    examine.mock.restore();
    assert.deepEqual(summaries(index, [a]), ['A longer text for a']);
    assert.equal(logged().length, 1);
    assert.ok(logged()[0].startsWith(`Error reading ${historyFile}: ENOENT`), logged()[0]);

    fs.renameSync(beside('away'), historyFile);
    await refresh(index);
    assert.deepEqual(summaries(index, [a]), ['Another, longer text for a']);
    await assertLikeNewBuild(index);
  });

  it('that the database refuses fails the refresh', async () => {
    session('a', [user('a', 0, 'Short goal')]);
    const index = await builtIndex();
    index.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'refused by a rule'); END");
    writeHistory([['a', 'A longer text for a']]);

    await assert.rejects(refresh(index), /refused by a rule/);
    assert.deepEqual(logged(), []);
  });

  it('that is not text is ignored, as is a time too large to store', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    write(historyFile, [{ sessionId: 'a', display: { not: 'text' }, timestamp: 1e17 }]);

    const index = await builtIndex();

    assert.deepEqual(summaries(index, [a]), ['Short goal']);
    assert.equal(index.db.prepare('SELECT ts FROM history').get().ts, null);
  });
});

describe('prices', () => {
  const rates = (output) => ({ input: 0, output, cacheRead: 0, cacheWrite: 0 });
  const raisePrice = (output) => pricing.getHistory().entries.push({ effectiveFrom: '2026-01-01', prices: { [SONNET]: rates(output) } });
  const repriced = { parsed: 0, removed: 0, repriced: true, rebuilt: true };

  it('from a changed history alter costs without reading a file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1), reply('m2', 1, { usage: null })]);
    const index = await builtIndex();

    raisePrice(1_000_000);

    assert.deepEqual(await refresh(index), repriced);
    assert.equal(rowOf(index, a).cost, 100);
    await assertLikeNewBuild(index);
    assert.equal((await refresh(index)).repriced, false);
  });

  it('from config.json alter costs without reading a file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();

    config.get().pricing = { [SONNET]: rates(2_000_000) };

    assert.deepEqual(await refresh(index), repriced);
    assert.equal(rowOf(index, a).cost, 200);
    await assertLikeNewBuild(index);
  });

  it('are recalculated after an interruption, even when they are back to what they were', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();
    raisePrice(1_000_000);
    index.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'power cut'); END");
    await assert.rejects(refresh(index), /power cut/);
    index.db.exec('DROP TRIGGER stop');

    pricing.getHistory().entries.pop();

    assert.equal((await refresh(index)).repriced, true);
    await assertLikeNewBuild(index);
  });
});

describe('two servers with different prices sharing an index file', () => {
  /** refreshIndex and pricing from a second copy of the server's modules, still at the first prices. */
  function serverWithOldPrices() {
    const own = Object.keys(require.cache).filter((file) => path.dirname(file) === __dirname);
    const kept = own.map((file) => [file, require.cache[file]]);
    for (const file of own) delete require.cache[file];
    const copy = { ...require('./index-refresh'), pricing: require('./pricing') };
    copy.pricing.init({ historyPath: beside('pricing-history.json') });
    for (const file of Object.keys(require.cache)) if (path.dirname(file) === __dirname) delete require.cache[file];
    for (const [file, module] of kept) require.cache[file] = module;
    return copy;
  }

  const raisePrice = () => pricing.getHistory().entries.push({
    effectiveFrom: '2026-01-01', prices: { [SONNET]: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }
  });
  let mine, theirs, files;

  beforeEach(async () => {
    files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    [mine, theirs] = [openAt(beside('index.db')), openAt(beside('index.db'))];
    await refresh(mine);
  });

  /** A session with more messages than one batch recalculates, so the other server gets a turn part way. */
  const writeLongSession = () =>
    session('long', [user('long', 0), ...Array.from({ length: 10_050 }, (_, i) => reply(`long${i}`, 1, { output: 1 }))]);

  it('derives sessions at the new prices when the other derived some during the recalculation', async () => {
    const long = writeLongSession();
    await refresh(mine);
    raisePrice();

    const job = refresh(mine);
    deriveSessions(theirs.db, { localMachine: LOCAL });
    assert.notEqual(rowOf(mine, long).cost, 10_050);
    await job;

    assert.equal(rowOf(mine, long).cost, 10_050);
    await assertLikeNewBuild(mine);
  });

  it('stops recalculating when the other has started to', async () => {
    writeLongSession();
    await refresh(mine);
    raisePrice();
    const costOfLast = () => mine.db.prepare('SELECT cost FROM messages ORDER BY rowid DESC LIMIT 1').get().cost;
    const before = costOfLast();

    const job = refresh(mine);
    setMeta(theirs.db, 'priceFingerprint', 'of the other server');
    await job;

    // The rest would otherwise be at one server's prices and named as the other's
    assert.equal(costOfLast(), before);
    assert.equal(getMeta(theirs.db, 'priceFingerprint'), 'of the other server');
    await refresh(mine);
    await assertLikeNewBuild(mine);
  });

  it('corrects files the other stored at old prices after the recalculation', async () => {
    const old = serverWithOldPrices();
    const gate = beside('gate');
    const workerScript = beside('gated-worker.js');
    fs.writeFileSync(workerScript, `
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!require('node:fs').existsSync(${JSON.stringify(gate)})) Atomics.wait(pause, 0, 0, 5);
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);
    for (const [i, file] of files.entries()) appendLine(file, reply(`n${i}`, 2));
    const options = { sources: sourcesOnDisk(), localMachine: LOCAL };

    const slow = old.refreshIndex(theirs, { ...options, parseOptions: { workers: 1, workerScript } });
    raisePrice();
    await refresh(mine);
    fs.writeFileSync(gate, '');
    await slow;

    assert.equal((await refresh(mine)).repriced, true);
    assert.equal(rowOf(mine, files[0]).cost, 200);
    await assertLikeNewBuild(mine);
  });

  it('ends at one set of prices when both recalculate at once', async () => {
    const old = serverWithOldPrices();
    old.pricing.getHistory().entries.pop();
    old.pricing.getHistory().entries.push({ effectiveFrom: '2026-01-01', prices: { [SONNET]: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 } } });
    raisePrice();

    await Promise.all([refresh(mine), old.refreshIndex(theirs, { sources: sourcesOnDisk(), localMachine: LOCAL })]);
    await refresh(mine);

    await assertLikeNewBuild(mine);
  });
});

describe('transcripts with malformed values', () => {
  const malformed = {
    'text that is not a number': 'x', 'an object': { a: 1 }, 'a number too large to store': 1e17, 'a number beyond any': '1e999'
  };

  for (const [name, value] of Object.entries(malformed)) {
    it(`count ${name} as 0, and keep the rest`, async () => {
      const usage = { input_tokens: value, cache_creation_input_tokens: value, cache_creation: { ephemeral_1h_input_tokens: value } };
      const a = session('a', [
        user('a', 0), reply('m1', 1, { output: value, usage: { ...usage, cache_read_input_tokens: value } }), reply('m2', 2, { output: 7 }),
        { type: 'system', subtype: 'turn_duration', durationMs: value }, { type: 'system', subtype: 'turn_duration', durationMs: 4000 }
      ]);
      const b = session('b', [user('b', 0), reply('m3', 1)]);

      const index = await builtIndex();

      const { input, output, cache_read: cacheRead, cache_write: cacheWrite, cost, duration_ms: duration, turn_count: turns } = rowOf(index, a);
      assert.deepEqual([input, output, cacheRead, cacheWrite, duration, turns], [10, 7, 1000, 0, 4000, 2]);
      assert.ok(cost > 0);
      assert.equal(rowOf(index, b).output, 100);
      assert.deepEqual(logged(), []);
    });
  }

  it('keep a model whose name holds half a character', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const a = session('a', [user('a', 0), reply('m1', 1, { model: 'claude-\ud83d' })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 2, { model: 'claude-\ud83d' })]);

    assert.equal(rowOf(await builtIndex(), a).primary_model, 'claude-\ufffd');
    assert.equal(warn.mock.callCount(), 2);
    for (const call of warn.mock.calls) assert.match(call.arguments[0], /no rate for model "claude-\ufffd"/);
  });

  it('count a model that is not text as unknown', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const a = session('a', [user('a', 0), reply('m1', 1, { model: { not: 'text' } })]);

    const row = rowOf(await builtIndex(), a);

    assert.deepEqual([row.primary_model, row.output], ['unknown', 100]);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /no rate for model "unknown"/);
  });

  it('count digits in quotes as the number', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { output: '7' }), reply('m2', 1, { output: 1 })]);

    assert.equal(rowOf(await builtIndex(), a).output, 8);
  });

  it('count messages as one when their ids differ only in half a character', async () => {
    const a = session('a', [user('a', 0), reply('m\ud83d', 1), reply('m\ud83e', 2, { output: 7 })]);
    const b = session('b', [user('b', 0), reply('m1', 1)]);

    const index = await builtIndex();

    assert.deepEqual([rowOf(index, a).output, rowOf(index, b).output], [7, 100]);
    assert.deepEqual(logged(), []);
  });

  it('keep a message apart from one without an id, whatever its id is', async () => {
    const withId = (id, requestId) => {
      const line = reply(null, 1);
      return { ...line, requestId, message: { ...line.message, id } };
    };
    // File 1, position 0, with each separator a key could have
    const a = session('a', [reply(null, 1), withId('#1', '0'), withId('#1.0', ''), withId('#1.0', undefined)]);

    const index = await builtIndex();

    assert.equal(rowOf(index, a).id, 1);
    assert.equal(rowOf(index, a).output, 400);
    assert.deepEqual(logged(), []);
  });

  it('leave out times too far from the present to be true', async () => {
    const at = (timestamp) => ({ type: 'system', timestamp });
    const extremes = ['-271821-04-20T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '1999-12-31T23:59:59.999Z',
      '2100-01-01T00:00:00.000Z', 0, 1e15, 'no time'].map(at);
    const a = session('a', [...extremes, user('a', 0), reply('m1', 1), ...extremes]);
    const b = session('b', [...extremes, { ...reply('m2', 1), timestamp: '+275760-09-13T00:00:00.000Z' }]);

    const index = await builtIndex();

    const times = (file) => {
      const { first_ts: first, last_ts: last, duration_ms: duration } = rowOf(index, file);
      return [first, last, duration];
    };
    assert.deepEqual(times(a), [minutes(0), minutes(1), 60_000]);
    assert.deepEqual(times(b), [null, null, 0]);
    assert.equal(index.db.prepare("SELECT ts FROM messages WHERE key LIKE 'm2:%'").get().ts, null);
    assert.deepEqual(logged(), []);
  });

  it('have at most the longest duration that can be stored exactly', async () => {
    const turns = Array(9100).fill({ type: 'system', subtype: 'turn_duration', durationMs: 1e12 });
    const a = session('a', [user('a', 0), reply('m1', 1), ...turns]);
    for (const name of ['agent-1', 'agent-2']) subagent(a, name, [reply(`m-${name}`, 1), ...turns]);

    const row = rowOf(await builtIndex(), a);

    assert.deepEqual([row.duration_ms, row.subagent_duration_ms], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
    assert.deepEqual(logged(), []);
  });
});

describe('transcripts that cannot be read', () => {
  it('are logged once, skipped, and read again when they change', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const b = session('b', [user('b', 0), reply('m2', 1)]);
    const text = fs.readFileSync(a, 'utf8');
    write(a, [null]);
    fs.appendFileSync(a, ' '.repeat(100)); // large enough to be listed

    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);

    assert.equal(rowOf(index, a), undefined);
    assert.equal(rowOf(index, b).output, 100);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl.*null/);

    fs.writeFileSync(a, text);
    appendLine(a, reply('m3', 2));
    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 200);
    await assertLikeNewBuild(index);
  });

  it('are tried again at every refresh while they cannot be opened, keeping what was known', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0), reply(`m-${id}`, 1)]));
    fs.chmodSync(a, 0);
    const index = await builtIndex();
    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);

    appendLine(b, reply('m3', 2));
    fs.chmodSync(b, 0);
    assert.equal((await refresh(index)).parsed, 2);
    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);
    assert.equal(logged().length, 3);
    for (const line of logged()) assert.match(line, /[ab]\.jsonl.*EACCES/);

    for (const file of [a, b]) fs.chmodSync(file, 0o600);
    assert.equal((await refresh(index)).parsed, 2);
    assert.deepEqual([a, b].map((file) => rowOf(index, file).output), [100, 200]);
    await assertLikeNewBuild(index);
  });

  it('come back with a source that vanished after it was listed', async () => {
    const files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = openAt();
    const workerScript = beside('late-worker.js'); // starts once the files are listed
    fs.writeFileSync(workerScript, `
      require('node:fs').renameSync(${JSON.stringify(machineDir(LOCAL))}, ${JSON.stringify(beside('away'))});
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);

    await refresh(index, { parseOptions: { workers: 1, workerScript } });
    assert.deepEqual(files.map((file) => rowOf(index, file)), Array(25).fill(undefined));
    assert.equal(logged().length, 25);

    fs.renameSync(beside('away'), machineDir(LOCAL));
    assert.equal((await refresh(index)).parsed, 25);
    await assertLikeNewBuild(index);
  });

  it('include one holding a value the index cannot store', async () => {
    const a = session('a', [user({ not: 'an id' }, 0), reply('m1', 1)]);
    const b = session('b', [user('b', 0), reply('m2', 1)]);

    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);

    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl/);
  });

  it('include one that breaks a rule of the tables, leaving nothing of it', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0), reply(`m-${id}`, 1)]));
    const index = await builtIndex();
    index.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.key LIKE 'refused%'
      BEGIN SELECT RAISE(ABORT, 'refused by a rule'); END`);

    for (const file of [a, b]) appendLine(file, reply(`n-${file}`, 2));
    appendLine(a, reply('refused', 3));
    await refresh(index);

    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 200]);
    assert.equal(index.db.prepare('SELECT parsed_ok FROM files WHERE path = ?').get(a).parsed_ok, 0);
    assert.equal(index.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl: refused by a rule/);
    assert.equal((await refresh(index)).parsed, 0);
  });

  it('do not include one that the index has no room for, which fails the refresh', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();
    const { page_count: pages } = index.db.prepare('PRAGMA page_count').get();
    index.db.exec(`PRAGMA max_page_count = ${pages + 2}`);
    for (let n = 0; n < 1000; n++) appendLine(a, reply(`n${n}`, 2));

    await assert.rejects(refresh(index), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    assert.equal(rowOf(index, a).output, 100);
    assert.deepEqual(logged(), []);

    index.db.exec('PRAGMA max_page_count = 100000');
    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 100_100);
    await assertLikeNewBuild(index);
  });

  it('do not include links that lead nowhere, which are left out', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const loop = path.join(path.dirname(a), 'loop.jsonl');
    fs.symlinkSync(loop, loop);

    assert.equal(rowOf(await builtIndex(), a).output, 100);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /loop\.jsonl.*ELOOP/);
  });

  it('are retried when it was the worker that died, keeping what was known', async () => {
    const files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = await builtIndex();
    const workerScript = beside('doomed-worker.js');
    fs.writeFileSync(workerScript, `
      require('node:worker_threads').parentPort.on('message', (file) => {
        if (file === ${JSON.stringify(files[3])}) process.exit(3);
      });
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);
    for (const [i, file] of files.entries()) appendLine(file, reply(`n${i}`, 2));

    assert.equal((await refresh(index, { parseOptions: { workers: 2, workerScript } })).parsed, 25);

    assert.deepEqual([files[3], files[4]].map((file) => rowOf(index, file).output), [100, 200]);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /s3\.jsonl.*exited with code 3/);

    assert.equal((await refresh(index)).parsed, 1);
    await assertLikeNewBuild(index);
  });
});

describe('checkpoints', () => {
  const FEW = 50_000;
  const USUAL = 1000;
  const interval = ({ db }) => db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint;
  const walSize = () => fs.statSync(beside('index.db-wal')).size;

  /** The checkpoint intervals in force while a refresh runs, and its result. */
  async function watch(index) {
    const seen = new Set();
    let running = true;
    const job = refresh(index).finally(() => { running = false; });
    while (running) {
      seen.add(interval(index));
      await new Promise(setImmediate);
    }
    return { seen: [...seen], result: await job };
  }

  it('are few during a first build, which leaves an empty write-ahead log', async () => {
    const files = Array.from({ length: 30 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = openAt(beside('index.db'));

    const first = await watch(index);

    assert.deepEqual([first.seen, first.result.parsed], [[FEW], 30]);
    assert.deepEqual([interval(index), walSize()], [USUAL, 0]);

    for (const file of files) appendLine(file, reply('n', 2));
    const second = await watch(index);

    assert.deepEqual([second.seen, second.result.parsed], [[USUAL], 30]);
    assert.ok(walSize() > 0);
    await assertLikeNewBuild(index);
  });

  it('are as usual again after a first build that failed', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const index = openAt(beside('index.db'));
    index.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'power cut'); END");

    await assert.rejects(refresh(index), /power cut/);

    assert.deepEqual([interval(index), walSize()], [USUAL, 0]);
  });
});

describe('an interrupted refresh', () => {
  // Each stops the work at a later point
  const stops = {
    'while storing files': 'BEFORE INSERT ON files',
    'before the sessions are derived': 'BEFORE INSERT ON sessions',
    'before the index is marked as built': "BEFORE INSERT ON meta WHEN NEW.key = 'built'"
  };

  /** Fail a refresh of the index file at `stop`, and reopen the file. */
  async function interrupt(file, stop) {
    const index = openAt(file);
    index.db.exec(`CREATE TEMP TRIGGER stop ${stop} BEGIN SELECT RAISE(ABORT, 'power cut'); END`);
    await assert.rejects(refresh(index), /power cut/);
    open.splice(open.indexOf(index), 1);
    index.close();
    return openAt(file);
  }

  for (const [when, stop] of Object.entries(stops)) {
    it(`${when} of a first build is made good by the next`, async () => {
      session('a', [user('a', 0), reply('m1', 1)]);
      session('b', [user('b', 1), reply('m1', 1), reply('m2', 2)]);

      const index = await interrupt(beside('index.db'), stop);

      assert.equal((await refresh(index)).rebuilt, true);
      await assertLikeNewBuild(index);
    });
  }

  it('before changed sessions are derived is made good by the next, which reads no file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const b = session('b', [user('b', 1), reply('m1', 1), reply('m2', 2)]);
    const first = openAt(beside('index.db'));
    await refresh(first);
    open.splice(open.indexOf(first), 1);
    first.close();
    fs.rmSync(a);
    appendLine(b, reply('m3', 3));

    const index = await interrupt(beside('index.db'), stops['before the sessions are derived']);
    assert.equal(rowOf(index, a).output, 100);

    assert.deepEqual(await refresh(index), { parsed: 0, removed: 0, repriced: false, rebuilt: false });
    await assertLikeNewBuild(index);
  });
});

it('sessions keep their previous totals until a refresh has stored every file', async () => {
  const files = Array.from({ length: 450 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
  const index = await builtIndex();
  for (const [i, file] of files.entries()) appendLine(file, reply(`n${i}`, 2));

  const seen = new Set();
  let running = true;
  const job = refresh(index).finally(() => { running = false; });
  const changed = index.db.prepare('SELECT count(*) AS n FROM messages');
  const total = index.db.prepare('SELECT sum(output) AS n FROM sessions');
  while (running) {
    seen.add(`${changed.get().n} messages, ${total.get().n} tokens`);
    await new Promise(setImmediate);
  }

  assert.equal((await job).parsed, 450);
  const between = [...seen].filter((state) => !/^(450|900) /.test(state));
  assert.ok(between.length > 0, 'the refresh was seen part way');
  for (const state of between) assert.match(state, / 45000 tokens$/);
  assert.equal(total.get().n, 90_000);
});

it('any series of changes ends equal to a build from scratch', async () => {
  // A small fixed generator, so a failure repeats
  let state = 20261231;
  const random = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
  const pick = (list) => list[random(list.length)];
  const machines = [LOCAL, 'laptop', 'tower'];
  const tree = new Map(); // path -> lines
  let count = 0;

  const randomReply = () => reply(random(8) ? `m${count++}` : null, count,
    { model: pick([SONNET, OPUS, HAIKU, '<synthetic>']), output: 10 * random(20), tools: random(3) });
  const replies = () => Array.from({ length: 1 + random(4) }, randomReply);
  const save = (file, lines) => {
    write(file, lines, count);
    tree.set(file, lines);
  };
  const newMain = (machine) => mainPath(machine, pick(['-work', '-work-app']), `f${count++}`);

  const changes = {
    add() {
      const main = newMain(pick(machines));
      save(main, [user(`s${count}`, count), ...replies()]);
      if (random(2)) save(subagentPath(main, 'agent-1'), [user(`s${count}`, count), tree.get(main).at(-1), ...replies()]);
    },
    append(file) { save(file, [...tree.get(file), ...replies()]); },
    delete(file) {
      fs.rmSync(file);
      tree.delete(file);
    },
    copy(file) {
      const relative = path.relative(beside('sources'), file).split(path.sep).slice(1);
      save(path.join(machineDir(pick(machines)), ...relative), tree.get(file));
    },
    resume(file) { save(newMain(pick(machines)), [user(`s${count}`, count), ...tree.get(file), ...replies()]); }
  };

  const index = openAt();
  for (let i = 0; i < 5; i++) changes.add();
  await refresh(index);
  for (let step = 1; step <= 40; step++) {
    const file = tree.size > 0 ? pick([...tree.keys()]) : null;
    const change = file ? pick(Object.keys(changes)) : 'add';
    changes[change](file);
    const result = await refresh(index);
    assert.ok(result.parsed <= 2, `step ${step} (${change}) read ${result.parsed} files`);
    if (step % 10 === 0) await assertLikeNewBuild(index);
  }
  assert.deepEqual(logged(), []);
});
