const { describe, it, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getMeta } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const { content, rowOf, appendLine, writeHistory, refresh, setUpIndexes } = require('./index-harness');
const {
  SONNET, OPUS, HAIKU, LOCAL, user, reply, beside, machineDir, mainPath, subagentPath, write, session, subagent,
  coworkMeta, coworkSession, sourcesOnDisk
} = require('./transcript-tree');

const { openAt, builtIndex, assertLikeNewBuild, logged } = setUpIndexes();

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
