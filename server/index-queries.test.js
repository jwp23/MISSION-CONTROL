const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { buildHistoryIndex } = require('./parser');
const { openIndex } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const { scopeOf, sessionPage, sessionDetail, wipSessions } = require('./index-queries');
const { parsePageQuery, pageRows, SORT_FIELDS } = require('./session-page');
const scanner = require('./scanner');
const scope = require('./scope');
const timerange = require('./timerange');
const {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, beside, createTree, removeTree, machineDir, write, session,
  subagent, coworkSession, sourcesOnDisk
} = require('./transcript-tree');

const MULTIPLIER = 3; // not the one in the config, which queries must not use

/** Session overrides, without a prototype as session-state.js keeps them. */
const overridesOf = (entries) => Object.assign(Object.create(null), entries);

// --- The answers of the in-memory path, as server/index.js puts them together ---

async function readInMemory(overrides) {
  const sources = sourcesOnDisk();
  const histories = new Map();
  for (const { kind, machine } of sources) {
    if (kind !== 'cowork') histories.set(machine, await buildHistoryIndex(path.join(machineDir(machine), 'history.jsonl')));
  }
  scanner.sessionCache.clear();
  const discovered = await scanner.discoverSessions(sources, histories);
  const scoped = (query) => scope.scopedSessions(discovered, query, LOCAL);
  const timeSaved = ({ metrics: { totalDurationMs: ms } }) =>
    ({ sessionDurationMs: ms, estimatedManualMs: ms * MULTIPLIER, timeSavedMs: ms * (MULTIPLIER - 1), multiplier: MULTIPLIER });
  const statusFields = (id) => ({ status: overrides[id]?.status ?? null, statusNote: overrides[id]?.note ?? null });

  const sessionRow = (s) => ({
    sessionId: s.sessionId,
    sessionName: s.sessionName || null,
    summary: overrides[s.sessionId]?.summary ?? s.summary,
    primaryModel: s.primaryModel,
    models: s.models,
    firstTimestamp: s.firstTimestamp,
    lastTimestamp: s.lastTimestamp,
    totalTokens: s.metrics.totalInputTokens + s.metrics.totalOutputTokens
      + s.metrics.totalCacheReadTokens + s.metrics.totalCacheWriteTokens,
    totalCost: s.metrics.totalCost,
    durationMs: s.metrics.totalDurationMs,
    turnCount: s.metrics.turnCount,
    toolCallCount: s.metrics.toolCallCount,
    subagentCount: s.subagentCount,
    timeSaved: timeSaved(s),
    ...statusFields(s.sessionId),
    machine: s.machine,
    projectKey: s.projectKey,
    projectName: s.projectName,
    source: s.source
  });

  const entriesOf = (id) => Array.from(histories.values(), (history) => history[id]).filter(Boolean);
  const historyText = (id) => entriesOf(id).map((entry) => entry.display).join('\n');
  function historyOnlyRows(query) {
    const ids = new Set(Array.from(histories.values()).flatMap((history) => Object.keys(history)));
    for (const s of discovered) ids.delete(s.sessionId);
    const rows = Array.from(ids, (sessionId) => {
      const [{ display, project, timestamp }] = entriesOf(sessionId);
      return {
        sessionId, summary: overrides[sessionId]?.summary ?? display, project, firstTimestamp: timestamp,
        ...statusFields(sessionId), historyText: historyText(sessionId)
      };
    });
    return timerange.filterSessions(rows, timerange.parseRange(query));
  }

  return {
    page(query) {
      const page = parsePageQuery(query);
      const rows = scoped(query).map((s) => ({ ...sessionRow(s), historyText: historyText(s.sessionId) }));
      const withHistory = page.q && !query.project && !query.machine && !page.status;
      return pageRows(withHistory ? rows.concat(historyOnlyRows(query)) : rows, page);
    },
    details: () => scoped({}).map(({ messages, ...detail }) => ({ ...detail, timeSaved: timeSaved(detail) }))
  };
}

/** The value with costs rounded, since their last digits depend on the order of adding. */
function rounded(value, key = '') {
  if (/cost$/i.test(key)) return Math.round(value * 1e9) / 1e9;
  if (Array.isArray(value)) return value.map((v) => rounded(v));
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rounded(v, k)]));
}

const assertSame = (actual, expected, message) => assert.deepEqual(rounded(actual), rounded(expected), message);

// --- The fixture ---

function writeHistory(machine, entries) {
  write(path.join(machineDir(machine), 'history.jsonl'), entries);
}

async function builtIndex(file = ':memory:') {
  const index = openIndex({ path: file, codeFingerprint: 'test' });
  await refreshIndex(index, { sources: sourcesOnDisk(), localMachine: LOCAL });
  return index;
}

const DAY = 24 * 60;
// In an order that neither code points nor lower case would give
const TITLES = ['zebra crossing', 'Éclair recipe', 'eclair shop', 'ECLAIR shop', 'apple pie', 'Banana split',
  'éclair recipe', 'at 50%_a done', 'at 50xya done', `it's "quoted" text`, '_underscore first', '10 green bottles',
  '9 green bottles', 'İstanbul ferry times', 'ΟΔΟΣ in capitals', 'co-op planning', 'coop planning', 'Straße repairs'];
const MODELS = [SONNET, OPUS, HAIKU, 'Claude-Test', 'claude-test'];
const PROJECTS = ['work/app', 'work/tool', 'play/app', 'play/Zoo', 'play/élan'];

/** 60 sessions that differ in every column, with ties in each, and copies that lose to them. */
function writeMixedSessions() {
  for (let n = 0; n < 57; n++) {
    const id = `s-${String((n * 23) % 57).padStart(2, '0')}`;
    const machine = ['desk', 'laptop', 'Attic'][n % 3];
    const model = MODELS[n % MODELS.length];
    const start = (n % 40) * DAY + 5 * 60;
    const lines = [
      { ...user(id, start, TITLES[n % TITLES.length]), cwd: `/home/joe/${PROJECTS[n % PROJECTS.length]}` },
      reply(`m-${id}`, start + (n % 7), { model, output: 10 * (n % 11), tools: n % 3 })
    ];
    if (n % 4 === 0) lines.push(reply(`n-${id}`, start + 9, { model: MODELS[(n + 1) % MODELS.length], output: 5000 }));
    if (n % 5 === 0) lines.push({ type: 'custom-title', sessionId: id, customTitle: `Named É ${n % 10}` });
    const main = session(id, lines, { machine, project: `-${n % PROJECTS.length}`, mtime: start });
    for (let agent = 0; agent < n % 4; agent++) {
      subagent(main, `agent-${agent}`, [reply(`m-${id}`, start), reply(`a-${id}-${agent}`, start + 3, { model: HAIKU })], start);
    }
    if (n % 6 === 0) {
      session(id, [user(id, start, 'losing copy'), reply(`c-${id}`, start + 1, { output: 9 })],
        { machine: 'spare', project: `-${n % PROJECTS.length}`, mtime: start });
    }
  }
  session('empty', [{ type: 'system', subtype: 'note', sessionId: 'empty', text: 'x'.repeat(100) }]);
  coworkSession('cowork01', { title: 'Note tidying' }, [user('s-cowork', 3 * DAY), reply('cw-1', 3 * DAY + 1)]);
  coworkSession('cowork02', { title: ' ', userSelectedFolders: ['/Users/joe/work/tool'] },
    [user('s-folder', 4 * DAY), reply('cw-2', 4 * DAY + 1)]);
}

const typed = (sessionId, display, at, project = '/home/joe/work/app') =>
  ({ sessionId, display, timestamp: at === null ? undefined : minutes(at), project });

const OVERRIDES = overridesOf({
  's-01': { status: 'wip', note: 'finish it', summary: 'Édited by hand' },
  's-02': { status: 'wip', note: '' },
  's-03': { status: 'complete', note: 'done', summary: '' },
  's-04': { summary: 'edited BY hand too' },
  'only-desk': { status: 'wip', note: 'no transcript', summary: 'renamed walrus' },
  'no-such-session': { status: 'wip', note: '' },
  constructor: { status: 'wip', note: '' }
});

function writeMixedHistory() {
  writeHistory('desk', [
    typed('s-05', 'a much longer text than the summary, typed at the prompt on the desk machine', 1),
    typed('only-desk', 'walrus notes', 2 * DAY),
    typed('both', 'narwhal on the desk', 5 * DAY),
    typed('undated', 'a walrus without a date', null)
  ]);
  writeHistory('laptop', [
    typed('s-06', 'xylophone', 1),
    typed('both', 'ibex on the laptop', 9 * DAY, '/home/joe/elsewhere')
  ]);
  writeHistory('Attic', [typed('s-06', 'marimba', 1), typed('both', 'okapi in the attic', 7 * DAY)]);
}

describe('session queries over a mixed index', () => {
  let index, db, memory;

  before(async () => {
    createTree();
    config.get().pricing = Object.fromEntries(MODELS.map((model, i) =>
      [model, { input: i + 1, output: i + 2, cacheRead: i + 3, cacheWrite: i + 4 }]));
    writeMixedSessions();
    writeMixedHistory();
    index = await builtIndex();
    db = index.db;
    memory = await readInMemory(OVERRIDES);
  });

  after(() => {
    index.close();
    delete config.get().pricing;
    scanner.sessionCache.clear();
    removeTree();
  });

  const ask = (query, overrides = OVERRIDES) =>
    sessionPage(db, scopeOf(query), parsePageQuery(query), { overrides, multiplier: MULTIPLIER });

  /** Check a query's page against the in-memory answer, and return it. */
  function assertPage(query) {
    const actual = ask(query);
    assertSame(actual, memory.page(query), JSON.stringify(query));
    return actual;
  }

  const assertFinds = (query, total) => assert.equal(assertPage(query).total, total, JSON.stringify(query));

  it('has 60 sessions, and copies that lose', () => {
    assert.equal(ask({}).total, 60);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE shadowed_by IS NOT NULL').get().n, 10);
  });

  for (const sort of SORT_FIELDS) {
    for (const dir of ['asc', 'desc']) {
      it(`sorts by ${sort} ${dir}`, () => {
        assertPage({ sort, dir });
        assertPage({ sort, dir, q: 'a' });
      });
    }
  }

  it('pages without gaps or overlaps, and is empty past the end', () => {
    const whole = ask({ sort: 'machine' }).rows;
    const pages = ['0', '25', '50'].flatMap((offset) => assertPage({ sort: 'machine', offset, limit: '25' }).rows);
    assert.deepEqual(pages, whole);
    for (const offset of ['60', '9'.repeat(30), '9'.repeat(400)]) {
      assert.deepEqual(assertPage({ offset }), { total: 60, rows: [] });
    }
  });

  it('searches for literal text, ignoring case as JavaScript does', () => {
    assertFinds({ q: '50%_a' }, 3);
    assertFinds({ q: '%' }, 3);
    assertFinds({ q: 'it\'s' }, 3);
    assertFinds({ q: '"QUOTED"' }, 3);
    for (const q of ['_', 'É', 'é', 'i̇stanbul', 'οδος', 'οδοσ', 'STRASSE', 'NAMED é', 'S-1', 'nothing at all']) assertPage({ q });
    assert.notEqual(ask({ q: 'É' }).total, 0);
  });

  it('searches the history text of every machine', () => {
    assert.deepEqual(assertPage({ q: 'marimba' }).rows.map((r) => r.sessionId), ['s-06']);
    assert.deepEqual(assertPage({ q: 'XYLO' }).rows.map((r) => r.sessionId), ['s-06']);
    assertFinds({ q: 'marimba\nxylophone' }, 1);
  });

  it('finds the edited summary and not the one it hides', () => {
    assertFinds({ q: 'edited by hand' }, 1);
    assertFinds({ q: 'édited' }, 1);
    assertFinds({ q: 'walrus notes' }, 1);
    const hidden = ask({}, overridesOf({})).rows.find((r) => r.sessionId === 's-01').summary;
    assert.equal(assertPage({ q: hidden }).rows.some((r) => r.sessionId === 's-01'), false);
  });

  it('lists sessions that only history holds, as their first machine has them', () => {
    const [both] = assertPage({ q: 'ibex' }).rows;
    assert.equal(both.sessionId, 'both');
    // Machines are in the order of their sources, which ignores case
    assert.deepEqual([both.summary, both.firstTimestamp], ['okapi in the attic', minutes(7 * DAY)]);
    const day = new Date(minutes(7 * DAY)).toISOString().slice(0, 10);
    assertFinds({ q: 'ibex', from: day, to: day }, 1);
    assertFinds({ q: 'ibex', to: '2026-01-02' }, 0);
    assertFinds({ q: 'walrus' }, 2);
    assertFinds({ q: 'walrus', from: '2026-01-01' }, 1);
    for (const more of [{ project: 'work/app' }, { machine: 'desk' }, { status: 'wip' }]) assertFinds({ q: 'walrus', ...more }, 0);
  });

  it('keeps the order of history sources when a machine\'s rows are replaced', () => {
    db.exec(`CREATE TEMP TABLE moved AS SELECT * FROM history WHERE machine = 'Attic';
      DELETE FROM history WHERE machine = 'Attic';
      INSERT INTO history SELECT * FROM moved;
      DROP TABLE moved`);
    assertFinds({ q: 'narwhal' }, 1);
  });

  it('filters by status, project, machine and range', () => {
    assertFinds({ status: 'wip' }, 2);
    assertFinds({ status: 'wip', q: 'hand' }, 1);
    for (const project of [...PROJECTS, '(cowork)']) assert.notEqual(assertPage({ project }).total, 0, project);
    for (const machine of ['desk', 'laptop', 'Attic']) assert.notEqual(assertPage({ machine }).total, 0, machine);
    assertFinds({ project: 'nowhere' }, 0);
    assertFinds({ machine: 'spare' }, 0);
    assertPage({ project: '', machine: '' });
    assertPage({ from: '2026-01-05' });
    assertPage({ to: '2026-01-05' });
    assertPage({ from: '2026-01-05', to: '2026-01-10', tz: 'America/Los_Angeles', machine: 'desk', project: 'work/app' });
    assert.notDeepEqual(ask({ from: '2026-01-05', to: '2026-01-05' }),
      ask({ from: '2026-01-05', to: '2026-01-05', tz: 'America/Los_Angeles' }));
  });

  it('never shows a copy that lost', () => {
    assertFinds({ q: 'losing copy' }, 0);
    const ids = ask({ limit: '500' }).rows.map((r) => r.sessionId);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('answers each query from the overrides it is given', () => {
    const shown = (overrides) => {
      const { summary, status, statusNote } = ask({ q: 's-07' }, overrides).rows[0];
      return [summary, status, statusNote];
    };
    const [original] = shown(overridesOf({}));
    assert.deepEqual(shown(overridesOf({ 's-07': { status: 'wip', note: 'n', summary: 'Edited' } })), ['Edited', 'wip', 'n']);
    assert.deepEqual(shown(overridesOf({})), [original, null, null]);
  });

  it('gives every session in full', () => {
    const details = memory.details();
    assert.equal(details.length, 60);
    for (const expected of details) {
      assertSame(sessionDetail(db, expected.sessionId, { multiplier: MULTIPLIER }), expected, expected.sessionId);
    }
  });

  it('has no detail for an id without a transcript', () => {
    for (const id of ['only-desk', 'nope', '__proto__']) {
      assert.equal(sessionDetail(db, id, { multiplier: MULTIPLIER }), null, id);
    }
  });

  it('places every WIP mark, null where there is no transcript', () => {
    const { projectKey, machine } = memory.page({ q: 's-01' }).rows[0];
    const second = memory.page({ q: 's-02' }).rows[0];
    assert.deepEqual(wipSessions(db, OVERRIDES), {
      's-01': { ...OVERRIDES['s-01'], projectKey, machine },
      's-02': { ...OVERRIDES['s-02'], projectKey: second.projectKey, machine: second.machine },
      'only-desk': { ...OVERRIDES['only-desk'], projectKey: null, machine: null },
      'no-such-session': { ...OVERRIDES['no-such-session'], projectKey: null, machine: null },
      constructor: { ...OVERRIDES.constructor, projectKey: null, machine: null }
    });
  });
});

describe('session queries on an index file', () => {
  let index;

  beforeEach(createTree);
  afterEach(() => {
    index.close();
    removeTree();
  });

  it('keeps overrides out of it, and does not wait for a server that is writing', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const file = beside('index.db');
    index = await builtIndex(file);
    index.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const contents = () => [file, `${file}-wal`].map((name) => fs.readFileSync(name).toString('latin1'));
    const before = contents();
    const writer = openIndex({ path: file, codeFingerprint: 'test' });
    writer.db.exec('BEGIN IMMEDIATE');

    const { rows } = sessionPage(index.db, scopeOf({}), parsePageQuery({ sort: 'summary' }),
      { overrides: overridesOf({ a: { status: 'wip', note: '', summary: 'Edited by hand' } }), multiplier: 1 });

    writer.db.exec('ROLLBACK');
    assert.deepEqual([rows[0].summary, rows[0].status], ['Edited by hand', 'wip']);
    assert.deepEqual(contents(), before);
    writer.close();
  });
});

describe('scopeOf', () => {
  it('reads the scope of a request', () => {
    const query = { project: 'work/app', machine: 'desk', from: '2026-06-01', to: '2026-06-30', tz: 'America/Los_Angeles' };
    assert.deepEqual(scopeOf(query), {
      project: 'work/app', machine: 'desk', range: timerange.parseRange(query), timeZone: 'America/Los_Angeles'
    });
  });

  it('leaves out what the request does not limit', () => {
    const everything = { project: null, machine: null, range: { from: null, to: null }, timeZone: 'UTC' };
    assert.deepEqual(scopeOf({}), everything);
    assert.deepEqual(scopeOf({ project: '', machine: '', from: '', to: 'x', tz: 'nowhere' }), everything);
  });

  it('makes text of a repeated parameter, which SQL could not take', () => {
    const { project, machine } = scopeOf({ project: ['a', 'b'], machine: { x: '1' } });
    assert.deepEqual([typeof project, typeof machine], ['string', 'string']);
  });
});
