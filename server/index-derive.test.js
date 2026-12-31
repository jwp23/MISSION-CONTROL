const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const config = require('./config');
const { duplicateRows } = require('./index-queries');
const { openIndex, setMeta, transaction } = require('./session-index');
const { deriveSessions, markAffected, storeFile } = require('./index-derive');
const { readTranscript } = require('./parser');
const { listTranscripts } = require('./scanner');
const {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, createTree, removeTree, mainPath, subagentPath, write, session,
  subagent, coworkSession, sourcesOnDisk
} = require('./transcript-tree');

let indexes;

beforeEach(() => {
  createTree();
  indexes = [];
});

afterEach(() => {
  for (const index of indexes) index.close();
  delete config.get().pricing;
  removeTree();
});

const listTree = () => listTranscripts(sourcesOnDisk());

// --- Reading sessions from an index ---

const tokens = (input, output, cacheRead, cacheWrite, cost) => ({ input, output, cacheRead, cacheWrite, cost });

function byModel(rows, prefix = '') {
  const entries = rows.map((r) => [r.model, tokens(r[`${prefix}input`], r[`${prefix}output`],
    r[`${prefix}cache_read`], r[`${prefix}cache_write`], r[`${prefix}cost`])]);
  return Object.fromEntries(entries.filter(([, t]) => t.input || t.output || t.cacheRead || t.cacheWrite));
}

function sessionFromRow(row, models) {
  const metrics = {
    totalInputTokens: row.input,
    totalOutputTokens: row.output,
    totalCacheReadTokens: row.cache_read,
    totalCacheWriteTokens: row.cache_write,
    totalCost: row.cost,
    totalDurationMs: row.duration_ms,
    turnCount: row.turn_count,
    toolCallCount: row.tool_calls,
    messageCount: row.message_count,
    tokensByModel: byModel(models)
  };
  if (row.subagent_count !== null) {
    metrics.subagentDurationMs = row.subagent_duration_ms;
    metrics.subagentTokensByModel = byModel(models, 'sub_');
    metrics.subagentCountByModel = Object.fromEntries(models.filter((m) => m.sub_count).map((m) => [m.model, m.sub_count]));
  }
  return {
    sessionId: row.session_id,
    sessionName: row.session_name,
    cwd: row.cwd,
    filePath: row.path,
    summary: row.summary,
    firstTimestamp: row.first_ts,
    lastTimestamp: row.last_ts,
    models: JSON.parse(row.models),
    primaryModel: row.primary_model,
    machine: row.machine,
    source: row.source ?? undefined,
    projectKey: row.project_key,
    projectName: row.project_name,
    encodedPath: row.encoded_path,
    fileSize: row.size,
    modified: Math.round(row.mtime_ms),
    subagentCount: row.subagent_count ?? undefined,
    metrics
  };
}

const modelRows = (db, id) =>
  db.prepare('SELECT * FROM session_models WHERE session = ? ORDER BY model').all(id);

/** Every row of an index by path; a copy that lost names the winner's path. */
function allRows(db) {
  const rows = db.prepare(`SELECT s.*, winner.path AS winner_path FROM sessions s
    LEFT JOIN sessions winner ON winner.id = s.shadowed_by`).all();
  return Object.fromEntries(rows.map((row) => {
    if (row.shadowed_by !== null) assert.ok(row.winner_path, `${row.path} names a winner that has a row`);
    return [row.path, { ...sessionFromRow(row, modelRows(db, row.id)), shadowedBy: row.winner_path }];
  }));
}

/** Sessions by path; of a copy that lost, only the path of its winner. */
function sessionsByPath(db) {
  return Object.fromEntries(Object.entries(allRows(db)).map(([file, { shadowedBy, ...row }]) =>
    [file, shadowedBy ? { shadowedBy } : row]));
}

/** `actual` with each cost that is as good as equal replaced by the expected one. */
function alignCosts(actual, expected, key = '') {
  if (/cost$/i.test(key) && Math.abs(actual - expected) < 1e-9) return expected;
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return actual;
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, alignCosts(v, expected?.[k], k)]));
}

const assertSame = (actual, expected, message) =>
  assert.deepEqual(alignCosts(actual, expected), expected, message);

function newIndex(history = []) {
  const index = openIndex({ path: ':memory:', codeFingerprint: 'test' });
  indexes.push(index);
  const insert = index.db.prepare("INSERT INTO history (session_id, machine, display, project) VALUES (?, ?, ?, '')");
  for (const { sessionId, machine, display } of history) insert.run(sessionId, machine, display);
  return index.db;
}

/** Bring files and messages up to date with the tree, noting what each change affects. */
async function syncFiles(db) {
  const stored = new Map(db.prepare('SELECT id, path, main_path, mtime_ms, size FROM files').all().map((f) => [f.path, f]));
  const changes = [];
  for (const listing of listTree()) {
    const old = stored.get(listing.path);
    stored.delete(listing.path);
    if (old?.mtime_ms === listing.mtimeMs && old.size === listing.size) continue;
    changes.push({ listing, facts: await readTranscript(listing.path) });
  }
  transaction(db, () => {
    for (const { id, main_path: main } of stored.values()) {
      markAffected(db, main);
      db.prepare('DELETE FROM messages WHERE file_id = ?').run(id);
      db.prepare('DELETE FROM files WHERE id = ?').run(id);
    }
    for (const { listing, facts } of changes) {
      markAffected(db, listing.parentPath ?? listing.path);
      storeFile(db, listing, facts);
      markAffected(db, listing.parentPath ?? listing.path);
    }
  });
}

async function buildFromScratch({ localMachine = LOCAL, history } = {}) {
  const db = newIndex(history);
  await syncFiles(db);
  deriveSessions(db, { localMachine, all: true });
  return db;
}

/** The sessions of an index built from the tree. */
const builtSessions = async (options) => sessionsByPath(await buildFromScratch(options));

/** Derive only what changed, and check the outcome against a build from scratch. */
async function checkedUpdate(db, { localMachine = LOCAL } = {}) {
  await syncFiles(db);
  deriveSessions(db, { localMachine, all: false });
  const actual = allRows(db);
  assertSame(actual, allRows(await buildFromScratch({ localMachine })));
  assert.equal(db.prepare('SELECT count(*) AS n FROM dirty_sessions').get().n, 0);
  return actual;
}

const output = (row) => row.metrics.totalOutputTokens;

/** Price every model at 1, 2, 3 and 4 dollars per million input, output, cache read and cache write tokens. */
function setRoundPrices() {
  config.get().pricing = Object.fromEntries([SONNET, OPUS, HAIKU].map((model) =>
    [model, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }]));
}

/** Token totals with their cost at those prices. */
const priced = (input, output, cacheRead = 0, cacheWrite = 0) =>
  tokens(input, output, cacheRead, cacheWrite, (input + 2 * output + 3 * cacheRead + 4 * cacheWrite) / 1e6);

describe('storing a transcript', () => {
  const listing = (filePath) => listTree().find((l) => l.path === filePath);

  it('replaces the rows of a file already stored and keeps its id', async () => {
    const file = session('a', [user('a', 0), reply('m1', 1), reply(null, 2), reply('m2', 3)]);
    const db = newIndex();
    await syncFiles(db);
    const { id } = db.prepare('SELECT id FROM files').get();
    session('b', [user('b', 0)]);
    await syncFiles(db);

    session('a', [user('a', 0), reply('m1', 1, { output: 7, usage: { cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 20 } } })], { mtime: 5 });
    storeFile(db, listing(file), await readTranscript(file));

    assert.equal(db.prepare('SELECT id FROM files WHERE path = ?').get(file).id, id);
    const [message, ...others] = db.prepare('SELECT * FROM messages WHERE file_id = ?').all(id);
    assert.deepEqual(others, []);
    const { cost, ...stored } = message;
    assert.deepEqual(stored, {
      file_id: id, key: 'm1:req-m1', model: SONNET, ts: minutes(1), synthetic: 0, tool_calls: 0,
      input: 10, output: 7, cache_read: 1000, cache_write: 50, cache_write_1h: 20
    });
    assert.ok(cost > 0);
  });

  it('records a transcript that could not be read, without facts', async () => {
    const file = session('a', [user('a', 0), reply('m1', 1)]);
    const db = await buildFromScratch();

    markAffected(db, file);
    storeFile(db, listing(file), null);
    deriveSessions(db, { localMachine: LOCAL, all: false });

    const row = db.prepare('SELECT parsed_ok, session_id, size FROM files').get();
    assert.deepEqual({ ...row }, { parsed_ok: 0, session_id: null, size: fs.statSync(file).size });
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
    assert.deepEqual(allRows(db), {});
  });
});

describe('sessions derived from the index', () => {
  it('for a session on its own, with a name, tools and two models', async () => {
    const a = session('a', [
      user('a', 0), { type: 'custom-title', customTitle: 'Named' },
      reply('m1', 1, { tools: 2 }), reply('m2', 2, { model: OPUS, output: 9000 }), reply('m1', 3, { tools: 2, output: 150 }),
      { type: 'system', subtype: 'turn_duration', durationMs: 4000 }
    ]);

    setRoundPrices();

    assertSame((await builtSessions())[a], {
      sessionId: 'a',
      sessionName: 'Named',
      cwd: '/home/joe/work/app',
      filePath: a,
      summary: 'Please look into item a at minute 0',
      firstTimestamp: minutes(0),
      lastTimestamp: minutes(3),
      models: [SONNET, OPUS],
      primaryModel: OPUS,
      machine: LOCAL,
      source: undefined,
      projectKey: 'work/app',
      projectName: 'app',
      encodedPath: '-work-app',
      fileSize: fs.statSync(a).size,
      modified: minutes(0),
      subagentCount: undefined,
      metrics: {
        totalInputTokens: 20, totalOutputTokens: 9150, totalCacheReadTokens: 2000, totalCacheWriteTokens: 0,
        totalCost: 0.02432, totalDurationMs: 4000, turnCount: 2, toolCallCount: 2, messageCount: 3,
        tokensByModel: { [SONNET]: priced(10, 150, 1000), [OPUS]: priced(10, 9000, 1000) }
      }
    });
  });

  it('when a subagent repeats a message of its parent', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { tools: 1 })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 1, { tools: 1 }), reply('m2', 2, { output: 7 })]);

    setRoundPrices();

    assertSame((await builtSessions())[a].metrics, {
      totalInputTokens: 20, totalOutputTokens: 107, totalCacheReadTokens: 2000, totalCacheWriteTokens: 0,
      totalCost: 0.006234, totalDurationMs: 60_000, turnCount: 2, toolCallCount: 1, messageCount: 4,
      tokensByModel: { [SONNET]: priced(20, 107, 2000) },
      subagentDurationMs: 60_000,
      subagentTokensByModel: { [SONNET]: priced(10, 7, 1000) },
      subagentCountByModel: { [SONNET]: 1 }
    });
  });

  it('when two subagents share a message: the newer file holds it, then the lower path', async () => {
    const a = session('a', [user('a', 0)]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 1, { output: 1 }), reply('m2', 1, { output: 10 })], 1);
    subagent(a, 'agent-2', [user('a', 1), reply('m1', 1, { output: 2 })], 2);
    subagent(a, 'agent-3', [user('a', 1), reply('m2', 1, { output: 20 })], 1);

    const row = (await builtSessions())[a];

    assert.equal(output(row), 12);
    assert.equal(row.subagentCount, 3);
  });

  it('when all messages of a subagent were dropped: it still counts for its models', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: OPUS })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 4, { model: OPUS })]);

    const { metrics } = (await builtSessions())[a];

    assert.deepEqual(metrics.subagentCountByModel, { [OPUS]: 1 });
    assert.deepEqual(metrics.subagentTokensByModel, {});
    assert.equal(metrics.subagentDurationMs, 180_000);
    assert.equal(metrics.totalDurationMs, 60_000);
  });

  it('when a subagent brings models of its own, listed after those of the parent', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 1, { model: OPUS, output: 9000 }), reply('m3', 1)], 1);
    subagent(a, 'agent-2', [user('a', 1), reply('m4', 1, { model: HAIKU })], 2);

    const row = (await builtSessions())[a];

    assert.deepEqual(row.models, [SONNET, HAIKU, OPUS]);
    assert.equal(row.primaryModel, OPUS);
  });

  it('when two models are level: the one used first is the primary one', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: OPUS }), reply('m2', 2)]);

    assert.equal((await builtSessions())[a].primaryModel, OPUS);
  });

  it('when two models are level and a dropped copy has usage that the kept one lacks', async () => {
    const kept = reply('m1', 1, { model: OPUS, usage: null });
    const dropped = reply('m1', 1, { model: OPUS });
    const a = session('a', [user('a', 0), kept]);
    subagent(a, 'agent-1', [user('a', 1), dropped, reply('m2', 2), reply('m3', 3, { model: OPUS })]);
    const b = session('b', [user('b', 0), { ...kept, requestId: 'b' }]);
    subagent(b, 'agent-1', [user('b', 1), { ...dropped, requestId: 'b' }, reply('m4', 2)], 2);
    subagent(b, 'agent-2', [user('b', 1), reply('m5', 3, { model: OPUS })], 1);

    const rows = await builtSessions();

    // A dropped copy sets the order only among models its own file adds tokens for
    assert.deepEqual([a, b].map((file) => rows[file].primaryModel), [OPUS, SONNET]);
  });

  it('for a resumed session: the one that started first counts the message', async () => {
    const copied = reply('m1', 1, { tools: 3, model: OPUS, output: 900 });
    const first = session('a', [user('a', 0), copied]);
    const resumed = session('b', [user('b', 1), copied, reply('m2', 6, { output: 7 })]);

    const rows = await builtSessions();

    assert.equal(output(rows[first]), 900);
    assert.equal(output(rows[resumed]), 7);
    assert.equal(rows[resumed].metrics.toolCallCount, 0);
    assert.equal(rows[resumed].metrics.turnCount, 1);
    assert.equal(rows[resumed].primaryModel, OPUS);
    assert.deepEqual(Object.keys(rows[resumed].metrics.tokensByModel), [SONNET]);
  });

  it('for a resumed session sharing a message that a subagent holds', async () => {
    const shared = reply('m1', 1, { output: 50 });
    const first = session('a', [user('a', 0)]);
    subagent(first, 'agent-1', [user('a', 1), shared]);
    const resumed = session('b', [user('b', 5)]);
    subagent(resumed, 'agent-1', [user('b', 5), shared, reply('m2', 6, { output: 7 })]);

    const rows = await builtSessions();

    assert.equal(rows[first].metrics.subagentTokensByModel[SONNET].output, 50);
    assert.equal(rows[resumed].metrics.subagentTokensByModel[SONNET].output, 7);
    assert.equal(output(rows[resumed]), 7);
  });

  it('when sessions holding a message started together: earlier end, then lower id', async () => {
    const shared = reply('m1', 1, { output: 50 });
    const c = session('c', [user('c', 0), shared, user('c', 9)]);
    const b = session('b', [user('b', 0), shared, user('b', 3)]);
    const a = session('a', [user('a', 0), shared, user('a', 3)]);

    const rows = await builtSessions();

    assert.deepEqual([a, b, c].map((file) => output(rows[file])), [50, 0, 0]);
  });

  it('for one id on two machines, with and without a local machine', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', [...lines, reply('m2', 9)], { machine: 'laptop' });

    assert.deepEqual((await builtSessions({ localMachine: 'desk' }))[laptop], { shadowedBy: desk });
    assert.deepEqual((await builtSessions({ localMachine: null }))[desk], { shadowedBy: laptop });
  });

  it('for one id on three machines: the machine with the newest session wins', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', lines, { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });
    session('other', [user('other', 60), reply('m9', 61)], { machine: 'tower' });

    const local = await builtSessions({ localMachine: 'desk' });
    assert.deepEqual([local[laptop], local[tower]], [{ shadowedBy: desk }, { shadowedBy: desk }]);
    const none = await builtSessions({ localMachine: null });
    assert.deepEqual([none[desk], none[laptop]], [{ shadowedBy: tower }, { shadowedBy: tower }]);
  });

  it('for identical copies: machines tie on time and go by name', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const laptop = session('a', lines, { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });

    assert.deepEqual((await builtSessions({ localMachine: null }))[tower], { shadowedBy: laptop });
  });

  it('when a machine has no timestamps at all', async () => {
    const lines = [user('a', null), reply('m1', null)];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', [user('a', 0), reply('m1', 1)], { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });

    // Against a machine without a rank, the copy read last wins
    for (const localMachine of ['desk', null]) {
      const rows = await builtSessions({ localMachine });
      assert.deepEqual([rows[desk], rows[laptop]], [{ shadowedBy: tower }, { shadowedBy: tower }]);
      assert.equal(output(rows[tower]), 100);
    }
  });

  it('for copies within a machine: latest activity, then folder, newer file and lower path', async () => {
    const lines = (id) => [user(id, 0), reply(`m-${id}`, 1)];
    const later = session('z', [...lines('late'), reply('m2', 8)]);
    const earlier = session('a', lines('late'), { mtime: 9 });
    const newer = session('n2', lines('newer'), { mtime: 2 });
    const older = session('n1', lines('newer'), { mtime: 1 });
    const low = session('p1', lines('path'));
    const high = session('p2', lines('path'));
    // '-work' is read before '-work-app', although '/' sorts after '-'
    const firstFolder = session('f', lines('folder'), { project: '-work', mtime: 1 });
    const secondFolder = session('f', lines('folder'), { project: '-work-app', mtime: 5 });

    const rows = await builtSessions();

    assert.deepEqual([earlier, older, high, secondFolder].map((file) => rows[file]),
      [later, newer, low, firstFolder].map((shadowedBy) => ({ shadowedBy })));
  });

  it('for modification times less than a millisecond apart', async () => {
    const a = session('a', [user('a', 0)]);
    const [low, high] = ['agent-1', 'agent-2'].map((name, i) =>
      subagent(a, name, [user('a', 1), reply('m1', 1, { output: i + 1 })]));
    fs.utimesSync(low, 1_700_000_000.0001, 1_700_000_000.0001);
    fs.utimesSync(high, 1_700_000_000.0003, 1_700_000_000.0003);

    assert.equal(output((await builtSessions())[a]), 1);
  });

  it('for a session without an id, which is never a copy', async () => {
    const lines = [user(null, 0), reply('m1', 1, { output: 5 })];
    const x = session('x', lines, { machine: 'desk' });
    const y = session('y', lines, { machine: 'laptop' });

    const rows = await builtSessions();

    assert.equal(rows[x].sessionId, null);
    assert.deepEqual([output(rows[x]), output(rows[y])], [5, 0]);
  });

  it('for synthetic messages, which only count as messages', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: '<synthetic>', tools: 1 })]);

    const row = (await builtSessions())[a];

    assert.equal(row.metrics.messageCount, 2);
    assert.equal(row.metrics.turnCount, 0);
    assert.equal(row.primaryModel, 'unknown');
    assert.deepEqual(row.metrics.tokensByModel, {});
  });

  it('for messages without ids, which never repeat another', async () => {
    const lines = (id) => [user(id, 0), reply(null, 1, { output: 5 }), reply(null, 1, { output: 5 })];
    const a = session('a', lines('a'));
    const b = session('b', lines('b'));

    const rows = await builtSessions();

    assert.deepEqual([output(rows[a]), output(rows[b])], [10, 10]);
  });

  it('for messages without any usage, or with none but zeros', async () => {
    const zeros = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
    const a = session('a', [user('a', 0), reply('m1', 1, { usage: null }), reply('m2', 1, { usage: zeros, model: OPUS })]);

    const row = (await builtSessions())[a];

    assert.equal(row.metrics.turnCount, 2);
    assert.deepEqual(row.metrics.tokensByModel, {});
    assert.equal(row.primaryModel, SONNET);
  });

  it('with history text, used when longer than the summary of the transcript', async () => {
    const a = session('a', [user('a', 0, 'Short goal')]);
    const b = session('b', [user('b', 0, 'A goal longer than its history')]);
    const other = session('c', [user('c', 0, 'Known elsewhere')], { machine: 'laptop' });
    const history = [
      { machine: LOCAL, sessionId: 'a', display: 'The longer text from the history' },
      { machine: LOCAL, sessionId: 'b', display: 'Brief' },
      { machine: LOCAL, sessionId: 'c', display: 'The history of a different machine' }
    ];

    const rows = await builtSessions({ history });

    assert.deepEqual([a, b, other].map((file) => rows[file].summary),
      ['The longer text from the history', 'A goal longer than its history', 'Known elsewhere']);
  });

  it('for Cowork sessions, named and placed by their metadata', async () => {
    const lines = (id) => [user(id, 0, 'Short goal'), reply(`m-${id}`, 1)];
    const placed = coworkSession('aaaaaaaa', { title: ' Tidy up ', userSelectedFolders: ['/Users/joe/notes'] }, lines('w1'));
    const loose = coworkSession('bbbbbbbb', {}, [...lines('w2'), { type: 'agent-name', agentName: 'Own name' }]);
    const history = [{ machine: LOCAL, sessionId: 'w1', display: 'History never applies to Cowork' }];

    const rows = await builtSessions({ history });

    assert.deepEqual([placed, loose].map((file) => [rows[file].source, rows[file].sessionName, rows[file].cwd, rows[file].projectKey]),
      [['cowork', 'Tidy up', '/Users/joe/notes', 'notes'], ['cowork', 'Own name', null, '(cowork)']]);
    assert.equal(rows[placed].summary, 'Short goal');
  });
});

/** A reply without an id and with nothing read from the cache. */
const uncached = (model, input, output, at = 1) =>
  reply(null, at, { model, output, usage: { input_tokens: input, cache_read_input_tokens: 0 } });

describe('a session with subagents on other models', () => {
  let row;

  beforeEach(async () => {
    const a = session('a', [user('a', 0), uncached(OPUS, 5000, 2000), uncached(OPUS, 3000, 1000)]);
    subagent(a, 'agent-1', [uncached(SONNET, 2000, 800), uncached(SONNET, 1500, 600)]);
    subagent(a, 'agent-2', [uncached(HAIKU, 500, 200)]);
    setRoundPrices();
    const rows = await builtSessions();
    assert.deepEqual(Object.keys(rows), [a]);
    row = rows[a];
  });

  it('has the tokens of each model', () => {
    assertSame(row.metrics.tokensByModel,
      { [OPUS]: priced(8000, 3000), [SONNET]: priced(3500, 1400), [HAIKU]: priced(500, 200) });
  });

  it('includes subagents in its totals', () => {
    assert.deepEqual([row.metrics.totalInputTokens, output(row)], [12_000, 4600]);
  });

  it('lists the models of its subagents too', () => {
    assert.deepEqual(row.models.toSorted(), [HAIKU, OPUS, SONNET]);
  });

  it('counts its subagents', () => {
    assert.equal(row.subagentCount, 2);
  });

  it('has no count of subagents when there are none', async () => {
    const alone = session('alone', [user('alone', 0), uncached(OPUS, 1000, 500)]);
    assert.equal((await builtSessions())[alone].subagentCount, undefined);
  });

  it('counts subagents by the models they used, not those of the main session', () => {
    assert.deepEqual(row.metrics.subagentCountByModel, { [SONNET]: 1, [HAIKU]: 1 });
  });

  it('keeps the tokens of subagents by model, without those of the main session', () => {
    assertSame(row.metrics.subagentTokensByModel, { [SONNET]: priced(3500, 1400), [HAIKU]: priced(500, 200) });
  });
});

describe('the primary model of a session', () => {
  it('is the one with the most tokens, not the one used first', async () => {
    const a = session('a', [user('a', 0), uncached(OPUS, 100, 50)]);
    subagent(a, 'agent-1', [uncached(SONNET, 5000, 3000), uncached(SONNET, 5000, 3000)]);
    assert.equal((await builtSessions())[a].primaryModel, SONNET);
  });

  it('is the first one used when there are no token counts', async () => {
    const a = session('a', [reply(null, 1, { model: OPUS, usage: null }), reply(null, 2, { usage: null })]);
    assert.equal((await builtSessions())[a].primaryModel, OPUS);
  });

  it('is unknown in a session without replies', async () => {
    const a = session('a', [user('a', 0)]);
    const { primaryModel, models, metrics } = (await builtSessions())[a];
    assert.deepEqual([primaryModel, models, metrics.totalCost, metrics.messageCount], ['unknown', [], 0, 1]);
  });
});

describe('transcripts that hold one session id', () => {
  /** A transcript whose last entry is at the given minute, or that has no times at all. */
  const lasting = (id, last, options, file = id) =>
    session(file, [user(id, last === null ? null : 0), user(id, last)], options);
  const winners = (rows) => Object.keys(rows).filter((file) => !rows[file].shadowedBy).sort();

  it('leave only the one with the latest activity', async () => {
    const old = lasting('a', 1, {}, 'old');
    const latest = lasting('a', 2, {}, 'new');
    const rows = await builtSessions();
    assert.deepEqual(rows[old], { shadowedBy: latest });
    assert.equal(rows[latest].lastTimestamp, minutes(2));
  });

  it('do not affect sessions with ids of their own', async () => {
    const files = [lasting('a', 1), lasting('b', 2), lasting('c', 3)];
    assert.deepEqual(winners(await builtSessions()), files);
  });

  it('do not affect sessions without an id', async () => {
    const files = [lasting(null, 1, {}, 'no-id-1'), lasting(null, 1, {}, 'no-id-2'), lasting('a', 1)];
    assert.deepEqual(winners(await builtSessions()), files.toSorted());
  });

  it('leave the latest of three, in whatever order they are read', async () => {
    // Files changed at the same time are read by path
    lasting('a', 3, {}, 'f1');
    lasting('a', 1, {}, 'f2');
    lasting('a', 2, {}, 'f3');
    lasting('b', 1, {}, 'g1');
    lasting('b', 2, {}, 'g2');
    lasting('b', 3, {}, 'g3');
    const rows = await builtSessions();
    assert.deepEqual(winners(rows).map((file) => [rows[file].sessionId, rows[file].lastTimestamp]), [['a', minutes(3)], ['b', minutes(3)]]);
  });

  it('count one without a time as the oldest', async () => {
    const untimed = lasting('a', null, {}, 'untimed');
    const timed = lasting('a', 1, {}, 'timed');
    assert.deepEqual((await builtSessions())[untimed], { shadowedBy: timed });
  });

  const duplicatesOf = async (localMachine) => duplicateRows(await buildFromScratch({ localMachine }));

  it('are no duplicates when each id is on one machine', async () => {
    lasting('a', 1, { machine: 'alpha' });
    lasting('b', 1, { machine: 'beta' });
    assert.deepEqual(await duplicatesOf(null), []);
  });

  it('credit the local machine when a copy has all the same times', async () => {
    const copy = lasting('a', 1, { machine: 'alpha-copy' });
    const live = lasting('a', 1, { machine: 'zeta-live' });
    assert.deepEqual((await builtSessions({ localMachine: 'zeta-live' }))[copy], { shadowedBy: live });
    assert.deepEqual(await duplicatesOf('zeta-live'), [{ machine: 'alpha-copy', shadowedBy: 'zeta-live', sessionCount: 1 }]);
  });

  it('credit the machine with the newest session when none of them is local', async () => {
    const copy = lasting('shared', 1, { machine: 'alpha-copy' });
    const live = lasting('shared', 1, { machine: 'zeta-live' });
    lasting('later', 9, { machine: 'zeta-live' });
    assert.deepEqual((await builtSessions({ localMachine: 'some-third-box' }))[copy], { shadowedBy: live });
  });

  it('go to one machine for every shared session, whichever copy is newer', async () => {
    for (const [id, onCopy, onLive] of [['a', 5, 4], ['b', 3, 3]]) {
      lasting(id, onCopy, { machine: 'alpha-copy' });
      lasting(id, onLive, { machine: 'zeta-live' });
    }
    const rows = await builtSessions({ localMachine: 'zeta-live' });
    assert.deepEqual(winners(rows).map((file) => rows[file].machine), ['zeta-live', 'zeta-live']);
    assert.deepEqual(await duplicatesOf('zeta-live'), [{ machine: 'alpha-copy', shadowedBy: 'zeta-live', sessionCount: 2 }]);
  });

  it('go to the same machine in whatever order they were stored', async () => {
    const alpha = lasting('a', 1, { machine: 'alpha' });
    const zeta = lasting('a', 1, { machine: 'zeta' });
    for (const files of [[alpha, zeta], [zeta, alpha]]) {
      const db = newIndex();
      for (const file of files) storeFile(db, listTree().find((l) => l.path === file), await readTranscript(file));
      deriveSessions(db, { all: true });
      assert.deepEqual(winners(sessionsByPath(db)), [alpha]);
    }
  });

  it('are no duplicates when one machine holds them all', async () => {
    lasting('a', 1, {}, 'first');
    lasting('a', 2, {}, 'second');
    assert.deepEqual(await duplicatesOf(LOCAL), []);
  });
});

describe('deriving only what changed equals a build from scratch', () => {
  const shared = reply('m1', 1, { output: 50, tools: 1 });

  it('when the owner of a shared message changes so that another session owns it', async () => {
    const a = session('a', [user('a', 0), shared]);
    const b = session('b', [user('b', 1), shared]);
    const db = await buildFromScratch();
    assert.deepEqual([a, b].map((file) => output(allRows(db)[file])), [50, 0]);

    session('a', [user('a', 1), shared, user('a', 9)], { mtime: 1 });

    const rows = await checkedUpdate(db);
    assert.deepEqual([a, b].map((file) => output(rows[file])), [0, 50]);
  });

  it('when the owner drops the shared message', async () => {
    session('a', [user('a', 0), shared]);
    const b = session('b', [user('b', 1), shared]);
    const db = await buildFromScratch();

    session('a', [user('a', 0)], { mtime: 1 });

    assert.equal(output((await checkedUpdate(db))[b]), 50);
  });

  it('when the owner is deleted', async () => {
    const a = session('a', [user('a', 0), shared]);
    const b = session('b', [user('b', 1), shared]);
    const db = await buildFromScratch();

    fs.rmSync(a);

    const rows = await checkedUpdate(db);
    assert.deepEqual(Object.keys(rows), [b]);
    assert.equal(output(rows[b]), 50);
  });

  it('when a subagent holding a shared message is deleted', async () => {
    const a = session('a', [user('a', 0)]);
    const agent = subagent(a, 'agent-1', [user('a', 1), shared]);
    const b = session('b', [user('b', 1), shared]);
    const db = await buildFromScratch();

    fs.rmSync(agent);

    const rows = await checkedUpdate(db);
    assert.deepEqual([rows[a].subagentCount, output(rows[b])], [undefined, 50]);
  });

  it('when a winning copy is deleted: the other takes over, with the messages only it holds', async () => {
    const winner = session('a', [user('a', 0), reply('m0', 1)], { machine: 'desk' });
    const loser = session('a', [user('a', 0), shared], { machine: 'laptop' });
    const later = session('b', [user('b', 5), shared], { machine: 'laptop' });
    session('c', [user('c', 0)], { machine: 'desk' });
    const db = await buildFromScratch();
    assert.equal(output(allRows(db)[later]), 50);

    fs.rmSync(winner);

    const rows = await checkedUpdate(db);
    assert.equal(rows[loser].shadowedBy, null);
    assert.deepEqual([output(rows[loser]), output(rows[later])], [50, 0]);
  });

  it('when a new session moves a machine up the order: everything is rebuilt', async () => {
    const lines = [user('a', 0), shared];
    const laptop = session('a', lines, { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });
    const db = await buildFromScratch({ localMachine: null });
    assert.equal(allRows(db)[tower].shadowedBy, laptop);

    session('new', [user('new', 60)], { machine: 'tower' });

    const rows = await checkedUpdate(db, { localMachine: null });
    assert.equal(rows[laptop].shadowedBy, tower);
  });

  it('when only the local machine is different', async () => {
    const lines = [user('a', 0), shared];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', lines, { machine: 'laptop' });
    const db = await buildFromScratch({ localMachine: 'desk' });

    const rows = await checkedUpdate(db, { localMachine: 'laptop' });

    assert.deepEqual([rows[desk].shadowedBy, rows[laptop].shadowedBy], [laptop, null]);
  });

  it('when a new project shares the last folder name of another', async () => {
    const inFolder = (id, cwd) => [{ ...user(id, 0), cwd }];
    const a = session('a', inFolder('a', '/home/joe/work/app'));
    const db = await buildFromScratch();
    assert.equal(allRows(db)[a].projectName, 'app');

    const b = session('b', inFolder('b', '/home/joe/play/app'));
    const both = await checkedUpdate(db);
    assert.deepEqual([both[a].projectName, both[b].projectName], ['work/app', 'play/app']);

    fs.rmSync(b);
    assert.equal((await checkedUpdate(db))[a].projectName, 'app');
  });

  it('and leaves the rows of unrelated sessions alone', async () => {
    session('a', [user('a', 0), shared]);
    const b = session('b', [user('b', 1), shared]);
    const unrelated = session('c', [user('c', 2), reply('m9', 3)]);
    const db = await buildFromScratch();
    db.prepare("UPDATE sessions SET summary = 'untouched'").run();

    session('a', [user('a', 0), shared, reply('m2', 4)], { mtime: 1 });
    await syncFiles(db);
    deriveSessions(db, { localMachine: LOCAL, all: false });

    const rows = allRows(db);
    assert.equal(rows[unrelated].summary, 'untouched');
    assert.notEqual(rows[b].summary, 'untouched');
  });

  it('and does nothing when no session is marked and the order of machines is the same', async () => {
    session('a', [user('a', 0), shared]);
    const db = await buildFromScratch();
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();

    assert.equal(deriveSessions(db, { localMachine: LOCAL }), false);

    assert.equal(changes(), before);
  });

  it('and says whether it derived every session', async () => {
    const a = session('a', [user('a', 0), shared]);
    session('b', [user('b', 0)], { machine: 'laptop' });
    const db = await buildFromScratch();
    const derive = (localMachine) => deriveSessions(db, { localMachine });

    markAffected(db, a);
    assert.equal(derive(LOCAL), false);
    assert.equal(derive('laptop'), true);
    assert.equal(derive('laptop'), false);
    setMeta(db, 'derive_all', '1');
    assert.equal(derive('laptop'), true);
    assert.equal(derive('laptop'), false);
  });

  it('and keeps sessions, marks and order as they were when it fails', async () => {
    const a = session('a', [user('a', 0), shared]);
    const db = await buildFromScratch();
    const before = allRows(db);
    markAffected(db, a);
    db.prepare("UPDATE files SET models = 'not json'").run();

    assert.throws(() => deriveSessions(db, { localMachine: LOCAL, all: false }), SyntaxError);

    assert.deepEqual(allRows(db), before);
    assert.deepEqual(db.prepare('SELECT path FROM dirty_sessions').all().map((r) => r.path), [a]);
  });

  it('after every step of a long series of random changes', async () => {
    // A small fixed generator, so a failure repeats
    let state = 20261231;
    const random = (n) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 16) % n;
    };
    const pick = (list) => list[random(list.length)];
    const randomReply = () => reply(random(8) ? `m${random(12)}` : null, random(6), {
      model: pick([SONNET, OPUS, HAIKU, '<synthetic>']), output: 10 * random(4), tools: random(3)
    });
    const randomLines = () => [
      user(random(8) ? `s${random(6)}` : null, random(9) ? random(6) : null, `Work on part ${random(9)} of the plan`),
      ...Array.from({ length: random(6) }, randomReply)
    ];
    const randomMain = () => mainPath(pick(['desk', 'laptop', 'tower']), pick(['-work', '-work-app']), `f${random(4)}`);

    session('f0', randomLines());
    const db = await buildFromScratch();
    const counts = [];
    for (let step = 1; step <= 150; step++) {
      for (let change = random(3); change >= 0; change--) {
        const main = randomMain();
        const target = random(2) ? main : subagentPath(main, `agent-${random(3)}`);
        if (random(4)) write(target, randomLines(), 10 * step + random(2));
        else fs.rmSync(target, { force: true });
      }
      const rows = Object.values(await checkedUpdate(db, { localMachine: random(20) ? LOCAL : null }));
      if (step % 10 !== 0) continue;
      const counted = rows.filter((row) => !row.shadowedBy).map((row) => row.metrics);
      counts.push([rows.length, ...['totalOutputTokens', 'turnCount', 'toolCallCount', 'messageCount']
        .map((name) => counted.reduce((sum, metrics) => sum + metrics[name], 0))]);
    }
    // Every tenth step: transcripts, output tokens, turns, tool calls and messages
    assert.deepEqual(counts, [
      [6, 80, 5, 7, 9], [10, 150, 9, 9, 19], [13, 90, 8, 8, 22], [17, 100, 8, 6, 23], [18, 140, 12, 11, 30],
      [17, 130, 11, 9, 32], [18, 190, 12, 11, 33], [19, 230, 13, 12, 30], [21, 220, 13, 11, 29], [20, 230, 14, 14, 36],
      [17, 230, 15, 13, 39], [18, 200, 16, 16, 43], [16, 150, 18, 19, 47], [18, 140, 13, 12, 40], [17, 150, 12, 15, 40]
    ]);
  });
});
