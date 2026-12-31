const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getMeta } = require('./session-index');
const { knownMirror } = require('./index-refresh');
const { resolveSources } = require('./sources');
const { trackUnreadable } = require('./unreadable-paths');
const { content, rowOf, appendLine, writeHistory, refresh, setUpIndexes } = require('./index-harness');
const { LOCAL, user, reply, beside, machineDir, session, subagent, coworkMeta, coworkSession } = require('./transcript-tree');

const { builtIndex, assertLikeNewBuild, logged } = setUpIndexes();

const TEXT = 'A longer text typed at the prompt';
const project = (name) => path.join(machineDir(LOCAL), 'projects', name);
const cowork = (...parts) => path.join(machineDir('cowork'), ...parts);

/** Each level of the tree that can be locked, with whether what is there is reached only through it. */
const LEVELS = {
  'the folder of a machine': () => machineDir(LOCAL),
  'the folder of its projects': () => path.join(machineDir(LOCAL), 'projects'),
  'the folder of a project': () => project('-work-app'),
  'the folder of a session': () => project('-work-app/a'),
  'the folder of its subagents': () => project('-work-app/a/subagents'),
  'the Cowork folder': () => cowork(),
  'the folder of a Cowork account': () => cowork('account'),
  'the folder of a Cowork organization': () => cowork('account', 'org'),
  'the folder of a Cowork session': () => cowork('account', 'org', 'aaaaaaaa'),
  'the transcript folder of a Cowork session': () => cowork('account', 'org', 'aaaaaaaa', '.claude', 'projects', 'session'),
  'the metadata of a Cowork session': () => cowork('account', 'org', 'local_aaaaaaaa-meta.json')
};
const MODES = { 'nothing is allowed': 0, 'it can be listed and not entered': 0o600, 'it can be entered and not listed': 0o300 };
// Entering it is all that is needed, or listing it is no question
const HARMLESS = {
  'it can be entered and not listed': ['the folder of a machine', 'the folder of a session', 'the folder of a Cowork session'],
  'it can be listed and not entered': ['the metadata of a Cowork session']
};

/** Refresh, and give the paths that could not be read. */
async function refreshAndTrack(index) {
  const unreadable = trackUnreadable();
  await refresh(index, { unreadable });
  return unreadable.paths();
}

describe('without permission to read', () => {
  for (const [level, find] of Object.entries(LEVELS)) {
    for (const [what, mode] of Object.entries(MODES)) {
      if (HARMLESS[what]?.includes(level)) continue;

      it(`${level}, where ${what}, a refresh keeps what was known and reads the rest`, async () => {
        const a = session('a', [user('a', 0, 'Short goal'), reply('m1', 1)]);
        subagent(a, 'agent-1', [reply('m2', 2)]);
        coworkSession('aaaaaaaa', { title: 'Notes' }, [user('w', 0), reply('m3', 1)]);
        const elsewhere = session('b', [user('b', 0), reply('m4', 1)], { machine: 'laptop' });
        writeHistory([['a', TEXT]]);
        const index = await builtIndex();
        const known = content(index);

        const locked = find();
        const { mode: usual } = fs.statSync(locked);
        fs.chmodSync(locked, mode);
        try {
          appendLine(elsewhere, reply('m5', 2));
          for (let n = 1; n <= 2; n++) {
            assert.deepEqual(await refreshAndTrack(index), [locked]);
            assert.equal(logged().length, n);
            assert.ok(logged()[n - 1].startsWith(`Error reading ${locked}: EACCES`), logged()[n - 1]);
          }
          const others = ({ sessions }) => sessions.filter((row) => row.path !== elsewhere);
          assert.deepEqual(others(content(index)), others(known));
          assert.deepEqual(content(index).history, known.history);
          assert.equal(content(index).files.length, known.files.length);
          assert.equal(rowOf(index, elsewhere).output, 200);
        } finally {
          fs.chmodSync(locked, usual);
        }

        fs.rmSync(a);
        appendLine(elsewhere, reply('m6', 3));
        assert.deepEqual(await refreshAndTrack(index), []);
        assert.equal(rowOf(index, a), undefined);
        await assertLikeNewBuild(index);
      });
    }
  }

  it('a first build holds the rest', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const elsewhere = session('b', [user('b', 0), reply('m2', 1)], { machine: 'laptop' });
    fs.chmodSync(machineDir(LOCAL), 0);
    try {
      const index = await builtIndex();
      assert.deepEqual(content(index).sessions.map((row) => row.path), [elsewhere]);
      assert.equal(getMeta(index.db, 'built'), '1');
    } finally {
      fs.chmodSync(machineDir(LOCAL), 0o700);
    }
  });

  it('forgets a transcript deleted from a folder that can be read', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0), reply(`m-${id}`, 1)], { project: `-work-${id}` }));
    const index = await builtIndex();

    fs.rmSync(a);
    fs.chmodSync(path.dirname(b), 0);
    try {
      await refresh(index);
      assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);
    } finally {
      fs.chmodSync(path.dirname(b), 0o700);
    }
  });

  it('names a transcript that changed, at each refresh until it can be read', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();
    appendLine(a, reply('m2', 2));
    fs.chmodSync(a, 0);

    for (let n = 0; n < 2; n++) assert.deepEqual(await refreshAndTrack(index), [a]);
    assert.equal(rowOf(index, a).output, 100);

    fs.chmodSync(a, 0o600);
    assert.deepEqual(await refreshAndTrack(index), []);
    assert.equal(rowOf(index, a).output, 200);
  });

  it('names transcripts that workers could not read', async () => {
    const files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    fs.chmodSync(files[3], 0);
    const unreadable = trackUnreadable();

    await builtIndex({ unreadable });

    assert.deepEqual(unreadable.paths(), [files[3]]);
  });

  for (const [when, change] of [['did not change', () => {}], ['changed', () => writeHistory([['a', TEXT], ['b', TEXT]])]]) {
    it(`names a history.jsonl that ${when}, and keeps its text`, async () => {
      const a = session('a', [user('a', 0, 'Short goal'), reply('m1', 1)]);
      writeHistory([['a', TEXT]]);
      const index = await builtIndex();
      const historyFile = path.join(machineDir(LOCAL), 'history.jsonl');
      change();
      fs.chmodSync(historyFile, 0);

      for (let n = 1; n <= 2; n++) {
        assert.deepEqual(await refreshAndTrack(index), [historyFile]);
        assert.equal(logged().length, n);
      }
      assert.equal(rowOf(index, a).summary, TEXT);

      fs.chmodSync(historyFile, 0o600);
      assert.deepEqual(await refreshAndTrack(index), []);
      await assertLikeNewBuild(index);
    });
  }

  it('to the config, keeps every Claude Code session wherever it is stored, and follows Cowork', async () => {
    const a = session('a', [user('a', 0, 'Short goal'), reply('m1', 1)]);
    writeHistory([['a', TEXT]]);
    const [gone, kept] = ['aaaaaaaa', 'bbbbbbbb'].map((id) => coworkSession(id, { title: id }, [user(id, 0), reply(`m-${id}`, 1)]));
    const index = await builtIndex();
    fs.rmSync(gone);
    // The tree is outside this home folder
    const configPath = beside('home/config.toml');
    fs.mkdirSync(beside('home'));
    fs.writeFileSync(configPath, '', { mode: 0 });
    const unreadable = trackUnreadable();

    const resolved = resolveSources({
      configPath, homeDir: beside('home'), claudeDir: beside('home/.claude'), coworkDir: cowork(), unreadable,
      knownMirror: knownMirror(index)
    });
    await refresh(index, { ...resolved, unreadable });

    assert.deepEqual([rowOf(index, a)?.summary, rowOf(index, gone), rowOf(index, kept)?.machine], [TEXT, undefined, LOCAL]);
  });

  it('to a main transcript that is a link, keeps and follows its subagents', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const agent = subagent(a, 'agent-1', [reply('m2', 2)]);
    fs.mkdirSync(beside('locked'));
    fs.renameSync(a, beside('locked/a.jsonl'));
    fs.symlinkSync(beside('locked/a.jsonl'), a);
    const index = await builtIndex();
    assert.equal(rowOf(index, a).output, 200);
    fs.chmodSync(beside('locked'), 0);
    try {
      assert.deepEqual(await refreshAndTrack(index), [a]);
      assert.equal(content(index).files.length, 2);
      appendLine(agent, reply('m3', 3));
      await refresh(index);
      assert.equal(rowOf(index, a).output, 300);
    } finally {
      fs.chmodSync(beside('locked'), 0o700);
    }
    await refresh(index);
    await assertLikeNewBuild(index);
  });

  it('keeps what was read of a source that is not in the list for that reason', async () => {
    const a = session('a', [user('a', 0, 'Short goal'), reply('m1', 1)]);
    writeHistory([['a', TEXT]]);
    const index = await builtIndex();
    const unreadable = trackUnreadable();
    unreadable.note(beside('sources'), Object.assign(new Error('EPERM: not allowed'), { code: 'EPERM' }));

    await refresh(index, { sources: [], unreadable });

    assert.deepEqual([rowOf(index, a).summary, rowOf(index, a).output], [TEXT, 100]);
  });

  it('keeps no session whose Cowork metadata is gone or malformed', async () => {
    coworkSession('aaaaaaaa', { title: 'Notes' }, [user('w', 0), reply('m3', 1)]);
    const index = await builtIndex();

    coworkMeta('aaaaaaaa', { sessionId: 7 });
    await refresh(index);

    assert.deepEqual(content(index).sessions, []);
  });
});
