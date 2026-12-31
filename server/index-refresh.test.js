const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const pricing = require('./pricing');
const { openIndex, getMeta } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const {
  SONNET, OPUS, HAIKU, LOCAL, user, reply, beside, createTree, removeTree, machineDir, mainPath, subagentPath,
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

describe('history text', () => {
  const summaries = (index, files) => files.map((file) => rowOf(index, file).summary);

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

    fs.rmSync(path.join(machineDir(LOCAL), 'history.jsonl'));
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

  it('is left out, logging one line, while the file cannot be read', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    writeHistory([['a', 'A longer text for a']]);
    fs.chmodSync(path.join(machineDir(LOCAL), 'history.jsonl'), 0);

    const index = await builtIndex();
    await refresh(index);

    assert.deepEqual(summaries(index, [a]), ['Short goal']);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /history\.jsonl.*EACCES/);
  });

  it('that is not text is ignored', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    writeHistory([['a', { not: 'text' }]]);

    assert.deepEqual(summaries(await builtIndex(), [a]), ['Short goal']);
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

describe('transcripts that cannot be read', () => {
  it('are logged once, skipped, and read again when they change', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const b = session('b', [user('b', 0), reply('m2', 1)]);
    fs.chmodSync(a, 0);

    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);

    assert.equal(rowOf(index, a), undefined);
    assert.equal(rowOf(index, b).output, 100);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl.*EACCES/);

    fs.chmodSync(a, 0o600);
    appendLine(a, reply('m3', 2));
    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 200);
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
