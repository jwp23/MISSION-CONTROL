const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openIndex, transaction } = require('./session-index');
const { deriveSessions, markAffected, storeFile } = require('./index-derive');
const { readTranscript } = require('./parser');
const scanner = require('./scanner');

const SONNET = 'claude-sonnet-5';
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-4-5';
const LOCAL = 'desk';

// Times are given in minutes, for transcript lines and modification times alike
const minutes = (n) => Date.UTC(2026, 0, 1) + n * 60_000;
const iso = (n) => (n === null ? undefined : new Date(minutes(n)).toISOString());

let root, indexes;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-derive-'));
  indexes = [];
});

afterEach(() => {
  for (const index of indexes) index.close();
  scanner.sessionCache.clear();
  fs.rmSync(root, { recursive: true, force: true });
});

// --- Transcript lines ---

function user(sessionId, at, text = `Please look into item ${sessionId} at minute ${at}`) {
  return { type: 'user', sessionId: sessionId ?? undefined, cwd: '/home/joe/work/app', timestamp: iso(at), message: { content: text } };
}

function reply(id, at, { output = 100, model = SONNET, tools = 0, usage = {} } = {}) {
  return {
    type: 'assistant', timestamp: iso(at), requestId: id ? `req-${id}` : undefined,
    message: {
      id: id ?? undefined, model,
      usage: usage && { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 1000, ...usage },
      content: Array.from({ length: tools }, (_, i) => ({ type: 'tool_use', id: `${id}-tool-${i}`, name: 'Read' }))
    }
  };
}

// --- Fixture trees ---

const projectsDir = (machine) => path.join(root, machine, 'projects');
const mainPath = (machine, project, name) => path.join(projectsDir(machine), project, `${name}.jsonl`);
const subagentPath = (main, name) => path.join(main.replace(/\.jsonl$/, ''), 'subagents', `${name}.jsonl`);

function write(filePath, lines, mtime = 0) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  fs.utimesSync(filePath, minutes(mtime) / 1000, minutes(mtime) / 1000);
  return filePath;
}

/** Write a main transcript on a machine, by default the local one, and return its path. */
function session(name, lines, { machine = LOCAL, project = '-work-app', mtime = 0 } = {}) {
  return write(mainPath(machine, project, name), lines, mtime);
}

function subagent(main, name, lines, mtime = 0) {
  return write(subagentPath(main, name), lines, mtime);
}

function coworkSession(id, meta, lines) {
  const org = path.join(root, 'cowork', 'account', 'org');
  const file = write(path.join(org, id, '.claude', 'projects', 'session', `${id}-run.jsonl`), lines);
  fs.writeFileSync(path.join(org, `local_${id}-meta.json`), JSON.stringify({ sessionId: `local_${id}-rest`, ...meta }));
  return file;
}

/** The sources in the order sources.js gives them. */
function sourcesOnDisk() {
  const machines = fs.readdirSync(root).filter((name) => name !== 'cowork').sort((a, b) => a.localeCompare(b));
  const sources = machines.map((machine) => ({ machine, projectsDir: projectsDir(machine) }));
  const coworkDir = path.join(root, 'cowork');
  if (fs.existsSync(coworkDir)) sources.push({ kind: 'cowork', machine: LOCAL, projectsDir: coworkDir });
  return sources;
}

function listFolder(sessionsDir, source, { encodedPath, cowork }) {
  return scanner.listSessionFiles(sessionsDir, source.projectsDir).map((file) => ({
    path: file.filePath,
    parentPath: file.parentSessionId ? path.join(sessionsDir, `${file.parentSessionId}.jsonl`) : null,
    machine: source.machine,
    kind: source.kind ?? 'claude',
    encodedPath,
    mtimeMs: fs.statSync(file.filePath).mtimeMs,
    size: file.size,
    cowork
  }));
}

function listCowork(source) {
  const org = path.join(source.projectsDir, 'account', 'org');
  return fs.readdirSync(org).filter((name) => name.endsWith('.json')).flatMap((name) => {
    const meta = JSON.parse(fs.readFileSync(path.join(org, name), 'utf8'));
    const sessionsDir = path.join(org, meta.sessionId.slice(6, 14), '.claude', 'projects', 'session');
    const cowork = { title: meta.title ?? null, folder: meta.userSelectedFolders?.[0] ?? null };
    return listFolder(sessionsDir, source, { encodedPath: null, cowork });
  });
}

const listTree = () => sourcesOnDisk().flatMap((source) => (source.kind === 'cowork'
  ? listCowork(source)
  : fs.readdirSync(source.projectsDir).flatMap((encodedPath) =>
    listFolder(path.join(source.projectsDir, encodedPath), source, { encodedPath, cowork: null }))));

// --- The two ways to sessions ---

/** Sessions as the in-memory path returns them, in the shape of indexedSessions. */
async function sessionsInMemory(localMachine, history) {
  scanner.sessionCache.clear();
  const byMachine = new Map();
  for (const { machine, sessionId, display } of history) {
    byMachine.set(machine, { ...byMachine.get(machine), [sessionId]: { display } });
  }
  const discovered = await scanner.discoverSessions(sourcesOnDisk(), byMachine);
  const { sessions } = scanner.dedupeBySessionId(discovered, { localMachine });
  const kept = new Map(sessions.map((s) => [s.filePath, s]));
  const winnerById = new Map(sessions.map((s) => [s.sessionId, s.filePath]));
  const rows = {};
  for (const { filePath, sessionId } of discovered) {
    if (!kept.has(filePath)) {
      rows[filePath] = { shadowedBy: winnerById.get(sessionId) };
      continue;
    }
    // Messages are not kept per session, and time saved is worked out when read
    const { messages, timeSaved, modified, ...rest } = kept.get(filePath);
    rows[filePath] = { source: undefined, subagentCount: undefined, ...rest, modified: modified.getTime() };
  }
  return rows;
}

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

function indexedSessions(db) {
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

/** Build an index of the tree, check it against the in-memory path and return its rows by path. */
async function checkedSessions({ localMachine = LOCAL, history = [] } = {}) {
  const db = await buildFromScratch({ localMachine, history });
  const actual = indexedSessions(db);
  assertSame(actual, await sessionsInMemory(localMachine, history));
  return actual;
}

/** Derive only what changed, and check the outcome against a build from scratch. */
async function checkedUpdate(db, { localMachine = LOCAL } = {}) {
  await syncFiles(db);
  deriveSessions(db, { localMachine, all: false });
  const actual = allRows(db);
  assertSame(actual, allRows(await buildFromScratch({ localMachine })));
  assertSame(indexedSessions(db), await sessionsInMemory(localMachine, []));
  assert.equal(db.prepare('SELECT count(*) AS n FROM dirty_sessions').get().n, 0);
  return actual;
}

const output = (row) => row.metrics.totalOutputTokens;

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

describe('sessions derived from the index equal those of the in-memory path', () => {
  it('for a session on its own, with a name, tools and two models', async () => {
    const a = session('a', [
      user('a', 0), { type: 'custom-title', customTitle: 'Named' },
      reply('m1', 1, { tools: 2 }), reply('m2', 2, { model: OPUS, output: 9000 }), reply('m1', 3, { tools: 2, output: 150 }),
      { type: 'system', subtype: 'turn_duration', durationMs: 4000 }
    ]);

    const row = (await checkedSessions())[a];

    assert.equal(row.sessionName, 'Named');
    assert.equal(row.primaryModel, OPUS);
    assert.equal(row.projectName, 'app');
    assert.equal(row.subagentCount, undefined);
    assert.equal(row.metrics.turnCount, 2);
    assert.equal(row.metrics.totalDurationMs, 4000);
  });

  it('when a subagent repeats a message of its parent', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { tools: 1 })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 1, { tools: 1 }), reply('m2', 2, { output: 7 })]);

    const { metrics } = (await checkedSessions())[a];

    assert.equal(metrics.totalOutputTokens, 107);
    assert.equal(metrics.toolCallCount, 1);
    assert.equal(metrics.messageCount, 4);
    assert.equal(metrics.subagentTokensByModel[SONNET].output, 7);
  });

  it('when two subagents share a message: the newer file holds it, then the lower path', async () => {
    const a = session('a', [user('a', 0)]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 1, { output: 1 }), reply('m2', 1, { output: 10 })], 1);
    subagent(a, 'agent-2', [user('a', 1), reply('m1', 1, { output: 2 })], 2);
    subagent(a, 'agent-3', [user('a', 1), reply('m2', 1, { output: 20 })], 1);

    const row = (await checkedSessions())[a];

    assert.equal(output(row), 12);
    assert.equal(row.subagentCount, 3);
  });

  it('when all messages of a subagent were dropped: it still counts for its models', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: OPUS })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m1', 4, { model: OPUS })]);

    const { metrics } = (await checkedSessions())[a];

    assert.deepEqual(metrics.subagentCountByModel, { [OPUS]: 1 });
    assert.deepEqual(metrics.subagentTokensByModel, {});
    assert.equal(metrics.subagentDurationMs, 180_000);
    assert.equal(metrics.totalDurationMs, 60_000);
  });

  it('when a subagent brings models of its own, listed after those of the parent', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 1, { model: OPUS, output: 9000 }), reply('m3', 1)], 1);
    subagent(a, 'agent-2', [user('a', 1), reply('m4', 1, { model: HAIKU })], 2);

    const row = (await checkedSessions())[a];

    assert.deepEqual(row.models, [SONNET, HAIKU, OPUS]);
    assert.equal(row.primaryModel, OPUS);
  });

  it('when two models are level: the one used first is the primary one', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: OPUS }), reply('m2', 2)]);

    assert.equal((await checkedSessions())[a].primaryModel, OPUS);
  });

  it('when two models are level and a dropped copy has usage that the kept one lacks', async () => {
    const kept = reply('m1', 1, { model: OPUS, usage: null });
    const dropped = reply('m1', 1, { model: OPUS });
    const a = session('a', [user('a', 0), kept]);
    subagent(a, 'agent-1', [user('a', 1), dropped, reply('m2', 2), reply('m3', 3, { model: OPUS })]);
    const b = session('b', [user('b', 0), { ...kept, requestId: 'b' }]);
    subagent(b, 'agent-1', [user('b', 1), { ...dropped, requestId: 'b' }, reply('m4', 2)], 2);
    subagent(b, 'agent-2', [user('b', 1), reply('m5', 3, { model: OPUS })], 1);

    const rows = await checkedSessions();

    // A dropped copy sets the order only among models its own file adds tokens for
    assert.deepEqual([a, b].map((file) => rows[file].primaryModel), [OPUS, SONNET]);
  });

  it('for a resumed session: the one that started first counts the message', async () => {
    const copied = reply('m1', 1, { tools: 3, model: OPUS, output: 900 });
    const first = session('a', [user('a', 0), copied]);
    const resumed = session('b', [user('b', 1), copied, reply('m2', 6, { output: 7 })]);

    const rows = await checkedSessions();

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

    const rows = await checkedSessions();

    assert.equal(rows[first].metrics.subagentTokensByModel[SONNET].output, 50);
    assert.equal(rows[resumed].metrics.subagentTokensByModel[SONNET].output, 7);
    assert.equal(output(rows[resumed]), 7);
  });

  it('when sessions holding a message started together: earlier end, then lower id', async () => {
    const shared = reply('m1', 1, { output: 50 });
    const c = session('c', [user('c', 0), shared, user('c', 9)]);
    const b = session('b', [user('b', 0), shared, user('b', 3)]);
    const a = session('a', [user('a', 0), shared, user('a', 3)]);

    const rows = await checkedSessions();

    assert.deepEqual([a, b, c].map((file) => output(rows[file])), [50, 0, 0]);
  });

  it('for one id on two machines, with and without a local machine', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', [...lines, reply('m2', 9)], { machine: 'laptop' });

    assert.deepEqual((await checkedSessions({ localMachine: 'desk' }))[laptop], { shadowedBy: desk });
    assert.deepEqual((await checkedSessions({ localMachine: null }))[desk], { shadowedBy: laptop });
  });

  it('for one id on three machines: the machine with the newest session wins', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const desk = session('a', lines, { machine: 'desk' });
    const laptop = session('a', lines, { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });
    session('other', [user('other', 60), reply('m9', 61)], { machine: 'tower' });

    const local = await checkedSessions({ localMachine: 'desk' });
    assert.deepEqual([local[laptop], local[tower]], [{ shadowedBy: desk }, { shadowedBy: desk }]);
    const none = await checkedSessions({ localMachine: null });
    assert.deepEqual([none[desk], none[laptop]], [{ shadowedBy: tower }, { shadowedBy: tower }]);
  });

  it('for identical copies: machines tie on time and go by name', async () => {
    const lines = [user('a', 0), reply('m1', 1)];
    const laptop = session('a', lines, { machine: 'laptop' });
    const tower = session('a', lines, { machine: 'tower' });

    assert.deepEqual((await checkedSessions({ localMachine: null }))[tower], { shadowedBy: laptop });
  });

  it('when a machine has no timestamps at all', async () => {
    const lines = [user('a', null), reply('m1', null)];
    session('a', lines, { machine: 'desk' });
    session('a', [user('a', 0), reply('m1', 1)], { machine: 'laptop' });
    session('a', lines, { machine: 'tower' });

    await checkedSessions({ localMachine: 'desk' });
    await checkedSessions({ localMachine: null });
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

    const rows = await checkedSessions();

    assert.deepEqual([earlier, older, high, secondFolder].map((file) => rows[file]),
      [later, newer, low, firstFolder].map((shadowedBy) => ({ shadowedBy })));
  });

  it('for modification times less than a millisecond apart', async () => {
    const a = session('a', [user('a', 0)]);
    const [low, high] = ['agent-1', 'agent-2'].map((name, i) =>
      subagent(a, name, [user('a', 1), reply('m1', 1, { output: i + 1 })]));
    fs.utimesSync(low, 1_700_000_000.0001, 1_700_000_000.0001);
    fs.utimesSync(high, 1_700_000_000.0003, 1_700_000_000.0003);

    assert.equal(output((await checkedSessions())[a]), 1);
  });

  it('for a session without an id, which is never a copy', async () => {
    const lines = [user(null, 0), reply('m1', 1, { output: 5 })];
    const x = session('x', lines, { machine: 'desk' });
    const y = session('y', lines, { machine: 'laptop' });

    const rows = await checkedSessions();

    assert.equal(rows[x].sessionId, null);
    assert.deepEqual([output(rows[x]), output(rows[y])], [5, 0]);
  });

  it('for synthetic messages, which only count as messages', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { model: '<synthetic>', tools: 1 })]);

    const row = (await checkedSessions())[a];

    assert.equal(row.metrics.messageCount, 2);
    assert.equal(row.metrics.turnCount, 0);
    assert.equal(row.primaryModel, 'unknown');
    assert.deepEqual(row.metrics.tokensByModel, {});
  });

  it('for messages without ids, which never repeat another', async () => {
    const lines = (id) => [user(id, 0), reply(null, 1, { output: 5 }), reply(null, 1, { output: 5 })];
    const a = session('a', lines('a'));
    const b = session('b', lines('b'));

    const rows = await checkedSessions();

    assert.deepEqual([output(rows[a]), output(rows[b])], [10, 10]);
  });

  it('for messages without any usage, or with none but zeros', async () => {
    const zeros = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
    const a = session('a', [user('a', 0), reply('m1', 1, { usage: null }), reply('m2', 1, { usage: zeros, model: OPUS })]);

    const row = (await checkedSessions())[a];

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

    const rows = await checkedSessions({ history });

    assert.deepEqual([a, b, other].map((file) => rows[file].summary),
      ['The longer text from the history', 'A goal longer than its history', 'Known elsewhere']);
  });

  it('for Cowork sessions, named and placed by their metadata', async () => {
    const lines = (id) => [user(id, 0, 'Short goal'), reply(`m-${id}`, 1)];
    const placed = coworkSession('aaaaaaaa', { title: ' Tidy up ', userSelectedFolders: ['/Users/joe/notes'] }, lines('w1'));
    const loose = coworkSession('bbbbbbbb', {}, [...lines('w2'), { type: 'agent-name', agentName: 'Own name' }]);
    const history = [{ machine: LOCAL, sessionId: 'w1', display: 'History never applies to Cowork' }];

    const rows = await checkedSessions({ history });

    assert.deepEqual([placed, loose].map((file) => [rows[file].source, rows[file].sessionName, rows[file].cwd, rows[file].projectKey]),
      [['cowork', 'Tidy up', '/Users/joe/notes', 'notes'], ['cowork', 'Own name', null, '(cowork)']]);
    assert.equal(rows[placed].summary, 'Short goal');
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
    for (let step = 1; step <= 150; step++) {
      for (let change = random(3); change >= 0; change--) {
        const main = randomMain();
        const target = random(2) ? main : subagentPath(main, `agent-${random(3)}`);
        if (random(4)) write(target, randomLines(), 10 * step + random(2));
        else fs.rmSync(target, { force: true });
      }
      await checkedUpdate(db, { localMachine: random(20) ? LOCAL : null });
    }
  });
});
