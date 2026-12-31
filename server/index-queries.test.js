const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { openIndex } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const {
  scopeOf, sessionPage, sessionDetail, wipSessions, totals, projectRows, projectFolders, machineRows, duplicateRows,
  dailyRows
} = require('./index-queries');
const { parsePageQuery, SORT_FIELDS } = require('./session-page');
const timerange = require('./timerange');
const { usagePoints } = require('./usage-points');
const {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, beside, createTree, removeTree, machineDir, mainPath, write, session,
  subagent, coworkSession, sourcesOnDisk
} = require('./transcript-tree');

const MULTIPLIER = 3; // not the one in the config, which queries must not use

/** Session overrides, without a prototype as session-state.js keeps them. */
const overridesOf = (entries) => Object.assign(Object.create(null), entries);

/** The value with costs rounded, since their last digits depend on the order of adding. */
function rounded(value, key = '') {
  if (/cost$/i.test(key)) return Math.round(value * 1e9) / 1e9;
  if (Array.isArray(value)) return value.map((v) => rounded(v));
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rounded(v, k)]));
}

const assertSame = (actual, expected, message) => assert.deepEqual(rounded(actual), rounded(expected), message);

/** Also checks the order of keys, in which the dashboard lists models. */
function assertSameOrder(actual, expected, message) {
  assertSame(actual, expected, message);
  assert.equal(JSON.stringify(rounded(actual)), JSON.stringify(rounded(expected)), message);
}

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

// Every text in a column of the table, in the order it sorts. Texts in one list are equal
const TEXT_ORDER = {
  projectName: ['(cowork)', '(temp)', 'élan', 'play/app', 'tool', 'work/app', 'Zoo'],
  machine: ['Attic', 'desk', 'laptop'],
  primaryModel: [HAIKU, OPUS, SONNET, ['Claude-Test', 'claude-test'], 'unknown'],
  summary: ['', '_underscore first', '(no summary available)', '10 green bottles', '9 green bottles',
    'a walrus without a date', 'apple pie', 'at 50%_a done', 'at 50xya done', 'Banana split', 'co-op planning',
    'coop planning', ['Éclair recipe', 'éclair recipe'], ['ECLAIR shop', 'eclair shop'], 'Édited by hand',
    'edited BY hand too', 'İstanbul ferry times', 'it\'s "quoted" text', 'okapi in the attic',
    'Please look into item s-cowork at minute 4320', 'Please look into item s-folder at minute 5760',
    'renamed walrus', 'Straße repairs', 'zebra crossing', 'ΟΔΟΣ in capitals']
};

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
  let index, db;

  before(async () => {
    createTree();
    config.get().pricing = Object.fromEntries(MODELS.map((model, i) =>
      [model, { input: i + 1, output: i + 2, cacheRead: i + 3, cacheWrite: i + 4 }]));
    writeMixedSessions();
    writeMixedHistory();
    index = await builtIndex();
    db = index.db;
  });

  after(() => {
    index.close();
    delete config.get().pricing;
    removeTree();
  });

  const ask = (query, overrides = OVERRIDES) =>
    sessionPage(db, scopeOf(query), parsePageQuery(query), { overrides, multiplier: MULTIPLIER });

  const idsOf = ({ rows }) => rows.map((r) => r.sessionId);
  const numbered = (...numbers) => numbers.map((n) => `s-${String(n).padStart(2, '0')}`);

  function assertFinds(query, total) {
    const page = ask(query);
    assert.equal(page.total, total, JSON.stringify(query));
    return page;
  }

  /** Check that rows are in the order of a column, missing values lowest and level ones by session id. */
  function assertSorted(rows, sort, dir) {
    const placeOf = (value) => {
      if (value === null || value === undefined) return -1;
      if (!TEXT_ORDER[sort]) return value;
      const place = TEXT_ORDER[sort].findIndex((texts) => [texts].flat().includes(value));
      assert.notEqual(place, -1, `${value} has a place`);
      return place;
    };
    for (const [i, row] of rows.slice(1).entries()) {
      const [before, after] = [placeOf(rows[i][sort]), placeOf(row[sort])];
      const inOrder = before === after ? rows[i].sessionId < row.sessionId : (before < after) === (dir === 'asc');
      assert.ok(inOrder, `${rows[i].sessionId} (${rows[i][sort]}) before ${row.sessionId} (${row[sort]})`);
    }
  }

  it('has 60 sessions, and copies that lose', () => {
    assert.equal(ask({}).total, 60);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE shadowed_by IS NOT NULL').get().n, 10);
  });

  for (const sort of SORT_FIELDS) {
    for (const dir of ['asc', 'desc']) {
      it(`sorts by ${sort} ${dir}`, () => {
        for (const [q, total] of [['', 60], ['a', 54]]) {
          const { rows } = assertFinds({ sort, dir, q }, total);
          assert.equal(new Set(rows.map((r) => r.sessionId)).size, total);
          assertSorted(rows, sort, dir);
        }
      });
    }
  }

  it('pages without gaps or overlaps, and is empty past the end', () => {
    const whole = ask({ sort: 'machine' }).rows;
    const pages = ['0', '25', '50'].flatMap((offset) => ask({ sort: 'machine', offset, limit: '25' }).rows);
    assert.deepEqual(pages, whole);
    for (const offset of ['60', '9'.repeat(30), '9'.repeat(400)]) {
      assert.deepEqual(ask({ offset }), { total: 60, rows: [] });
    }
  });

  it('searches for literal text, ignoring case as JavaScript does', () => {
    assertFinds({ q: '50%_a' }, 3);
    assertFinds({ q: '%' }, 3);
    assertFinds({ q: 'it\'s' }, 3);
    assertFinds({ q: '"QUOTED"' }, 3);
    const accented = numbered(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 23, 24, 38, 39, 53, 54);
    const found = {
      _: numbered(2, 5, 17, 20, 32, 47), É: accented, é: accented,
      i̇stanbul: numbered(14, 29, 44), οδος: numbered(10, 37, 52), οδοσ: [], STRASSE: [],
      'NAMED é': numbered(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11),
      'S-1': numbered(10, 11, 12, 13, 14, 15, 16, 17, 18, 19), 'nothing at all': []
    };
    for (const [q, ids] of Object.entries(found)) assert.deepEqual(idsOf(ask({ q })).sort(), ids, q);
  });

  it('searches the history text of every machine', () => {
    assert.deepEqual(idsOf(ask({ q: 'marimba' })), ['s-06']);
    assert.deepEqual(idsOf(ask({ q: 'XYLO' })), ['s-06']);
    assertFinds({ q: 'marimba\nxylophone' }, 1);
  });

  it('finds the edited summary and not the one it hides', () => {
    assertFinds({ q: 'edited by hand' }, 1);
    assertFinds({ q: 'édited' }, 1);
    assertFinds({ q: 'walrus notes' }, 1);
    const hidden = ask({}, overridesOf({})).rows.find((r) => r.sessionId === 's-01').summary;
    assert.equal(hidden, 'Banana split');
    assert.deepEqual(idsOf(ask({ q: hidden })), numbered(16, 31));
  });

  it('lists sessions that only history holds, as their first machine has them', () => {
    const [both] = ask({ q: 'ibex' }).rows;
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
    const inProject = { 'work/app': 12, 'work/tool': 13, 'play/app': 11, 'play/Zoo': 11, 'play/élan': 11, '(cowork)': 1, nowhere: 0 };
    for (const [project, total] of Object.entries(inProject)) assertFinds({ project }, total);
    for (const [machine, total] of Object.entries({ desk: 22, laptop: 19, Attic: 19, spare: 0 })) assertFinds({ machine }, total);
    assertFinds({ project: '', machine: '' }, 60);
    assertFinds({ from: '2026-01-05' }, 50);
    assertFinds({ to: '2026-01-05' }, 12);
    const day = { from: '2026-01-05', to: '2026-01-05' };
    assert.deepEqual(idsOf(ask(day)), ['s-35', 's-43', 's-folder']);
    assert.deepEqual(idsOf(ask({ ...day, tz: 'America/Los_Angeles' })), ['s-01', 's-09']);
    assert.deepEqual(idsOf(ask({
      from: '2026-01-05', to: '2026-01-10', tz: 'America/Los_Angeles', machine: 'desk', project: 'work/app'
    })), ['s-09']);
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

  it('gives a session in full', () => {
    const tokens = (output, cost, messages = 1) =>
      ({ input: 10 * messages, output, cacheRead: 1000 * messages, cacheWrite: 0, cost });
    const detailOf = (id) => sessionDetail(db, id, { multiplier: MULTIPLIER });
    const file = fs.statSync(mainPath('desk', '-3', 's-12'));
    assertSame(detailOf('s-12'), {
      sessionId: 's-12',
      sessionName: null,
      cwd: '/home/joe/play/Zoo',
      filePath: mainPath('desk', '-3', 's-12'),
      summary: 'ECLAIR shop',
      firstTimestamp: minutes(3 * DAY + 300),
      lastTimestamp: minutes(3 * DAY + 303),
      models: ['Claude-Test', SONNET, HAIKU],
      primaryModel: HAIKU,
      metrics: {
        totalInputTokens: 40, totalOutputTokens: 330, totalCacheReadTokens: 4000, totalCacheWriteTokens: 0,
        totalCost: 0.02248, totalDurationMs: 180_000, turnCount: 4, toolCallCount: 0, messageCount: 5,
        tokensByModel: { 'Claude-Test': tokens(30, 0.00619), [HAIKU]: tokens(300, 0.01629, 3) },
        subagentDurationMs: 540_000,
        subagentTokensByModel: { [HAIKU]: tokens(300, 0.01629, 3) },
        subagentCountByModel: { [SONNET]: 3, [HAIKU]: 3 }
      },
      timeSaved: { sessionDurationMs: 180_000, estimatedManualMs: 540_000, timeSavedMs: 360_000, multiplier: 3 },
      subagentCount: 3,
      machine: 'desk',
      projectKey: 'play/Zoo',
      encodedPath: '-3',
      fileSize: file.size,
      modified: file.mtime,
      projectName: 'Zoo'
    });

    const { metrics, ...alone } = detailOf('s-00');
    assert.deepEqual([alone.sessionName, alone.primaryModel, 'subagentCount' in alone, 'source' in alone], ['Named É 0', OPUS, false, false]);
    assertSame(metrics, {
      totalInputTokens: 20, totalOutputTokens: 5000, totalCacheReadTokens: 2000, totalCacheWriteTokens: 0,
      totalCost: 0.02203, totalDurationMs: 540_000, turnCount: 2, toolCallCount: 0, messageCount: 3,
      tokensByModel: { [SONNET]: tokens(0, 0.00301), [OPUS]: tokens(5000, 0.01902) }
    });

    const cowork = detailOf('s-folder');
    assert.deepEqual([cowork.source, cowork.encodedPath, cowork.cwd, cowork.projectKey, cowork.sessionName],
      ['cowork', null, '/Users/joe/work/tool', 'work/tool', null]);
  });

  it('gives every session of the table in full, with the same numbers', () => {
    const { rows } = ask({ limit: '500' }, overridesOf({}));
    assert.equal(rows.length, 60);
    for (const row of rows) {
      const { metrics: m, ...detail } = sessionDetail(db, row.sessionId, { multiplier: MULTIPLIER });
      const { status, statusNote, ...shown } = row;
      const { cwd, filePath, encodedPath, fileSize, modified, ...common } = detail;
      assertSame(shown, {
        source: undefined, subagentCount: undefined, ...common, sessionName: detail.sessionName || null,
        totalTokens: m.totalInputTokens + m.totalOutputTokens + m.totalCacheReadTokens + m.totalCacheWriteTokens,
        totalCost: m.totalCost, durationMs: m.totalDurationMs, turnCount: m.turnCount, toolCallCount: m.toolCallCount
      }, row.sessionId);
    }
  });

  it('has no detail for an id without a transcript', () => {
    for (const id of ['only-desk', 'nope', '__proto__']) {
      assert.equal(sessionDetail(db, id, { multiplier: MULTIPLIER }), null, id);
    }
  });

  it('places every WIP mark, null where there is no transcript', () => {
    assert.deepEqual(wipSessions(db, OVERRIDES), {
      's-01': { ...OVERRIDES['s-01'], projectKey: 'work/app', machine: 'Attic' },
      's-02': { ...OVERRIDES['s-02'], projectKey: 'work/app', machine: 'laptop' },
      'only-desk': { ...OVERRIDES['only-desk'], projectKey: null, machine: null },
      'no-such-session': { ...OVERRIDES['no-such-session'], projectKey: null, machine: null },
      constructor: { ...OVERRIDES.constructor, projectKey: null, machine: null }
    });
  });

  // Every kind of limit, alone and together, with what is in it. Projects are largest first and models in the
  // order they are met, those of subagents too. `sums` are in the order of SUMS, `models` have their tokens, and
  // `days` are how many, the first, the last, and the sessions on them
  const SCOPES = [
    [{}, {
      sums: [60, 7, 1580, 86360, 158000, 1132700, 263, 158, 57, 217, 84, 252],
      models: { [SONNET]: 32920, [HAIKU]: 122930, [OPUS]: 30710, 'Claude-Test': 29690, 'claude-test': 29690 },
      subagentTokens: { [HAIKU]: 93240 },
      subagentCounts: { [SONNET]: 84, [HAIKU]: 84 },
      projects: { 'work/tool': 13, 'work/app': 12, 'play/app': 11, 'play/Zoo': 11, 'play/élan': 11, '(temp)': 1, '(cowork)': 1 },
      machines: { Attic: 19, desk: 22, laptop: 19 },
      days: [40, '2026-01-01', '2026-02-09', 59]
    }],
    [{ project: 'work/app' }, {
      sums: [12, 1, 330, 17350, 33000, 192020, 52, 33, 12, 45, 18, 54],
      models: { [SONNET]: 12670, [HAIKU]: 19980, [OPUS]: 18030 },
      subagentTokens: { [HAIKU]: 19980 },
      subagentCounts: { [SONNET]: 18, [HAIKU]: 18 },
      projects: { 'work/app': 12 },
      machines: { Attic: 4, desk: 4, laptop: 4 },
      days: [8, '2026-01-01', '2026-02-05', 12]
    }],
    [{ project: 'work/tool' }, {
      sums: [13, 1, 340, 17460, 34000, 225960, 59, 34, 12, 47, 18, 54],
      models: { [OPUS]: 12680, [HAIKU]: 38010, [SONNET]: 1110 },
      subagentTokens: { [HAIKU]: 19980 },
      subagentCounts: { [SONNET]: 18, [HAIKU]: 18 },
      projects: { 'work/tool': 13 },
      machines: { Attic: 4, desk: 5, laptop: 4 },
      days: [9, '2026-01-02', '2026-02-06', 13]
    }],
    [{ project: 'play/app' }, {
      sums: [11, 1, 310, 17250, 31000, 242960, 46, 31, 12, 42, 17, 51],
      models: { [HAIKU]: 30530, 'Claude-Test': 18030 },
      subagentTokens: { [HAIKU]: 18870 },
      subagentCounts: { [SONNET]: 17, [HAIKU]: 17 },
      projects: { 'play/app': 11 },
      machines: { Attic: 4, desk: 3, laptop: 4 },
      days: [8, '2026-01-03', '2026-02-07', 11]
    }],
    [{ project: 'play/Zoo' }, {
      sums: [11, 1, 300, 17150, 30000, 267220, 55, 30, 11, 41, 16, 48],
      models: { 'Claude-Test': 11660, [HAIKU]: 17760, 'claude-test': 18030 },
      subagentTokens: { [HAIKU]: 17760 },
      subagentCounts: { [SONNET]: 16, [HAIKU]: 16 },
      projects: { 'play/Zoo': 11 },
      machines: { Attic: 4, desk: 4, laptop: 3 },
      days: [8, '2026-01-04', '2026-02-08', 11]
    }],
    [{ project: 'play/élan' }, {
      sums: [11, 1, 290, 17050, 29000, 201330, 50, 29, 10, 40, 15, 45],
      models: { 'claude-test': 11660, [HAIKU]: 16650, [SONNET]: 18030 },
      subagentTokens: { [HAIKU]: 16650 },
      subagentCounts: { [SONNET]: 15, [HAIKU]: 15 },
      projects: { 'play/élan': 11 },
      machines: { Attic: 3, desk: 4, laptop: 4 },
      days: [8, '2026-01-05', '2026-02-09', 11]
    }],
    [{ project: '(cowork)' }, {
      sums: [1, 1, 10, 100, 1000, 3210, 1, 1, 0, 2, 0, 0],
      models: { [SONNET]: 1110 },
      subagentTokens: {},
      subagentCounts: {},
      projects: { '(cowork)': 1 },
      machines: { desk: 1 },
      days: [1, '2026-01-04', '2026-01-04', 1]
    }],
    [{ project: 'nowhere' }, {
      sums: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      models: {},
      subagentTokens: {},
      subagentCounts: {},
      projects: {},
      machines: {},
      days: [0, undefined, undefined, 0]
    }],
    [{ machine: 'desk' }, {
      sums: [22, 7, 550, 29050, 55000, 388570, 90, 55, 0, 76, 29, 87],
      models: { [SONNET]: 12400, [HAIKU]: 41380, [OPUS]: 10310, 'Claude-Test': 10190, 'claude-test': 10320 },
      subagentTokens: { [HAIKU]: 32190 },
      subagentCounts: { [SONNET]: 29, [HAIKU]: 29 },
      projects: { 'work/tool': 5, 'work/app': 4, 'play/Zoo': 4, 'play/élan': 4, 'play/app': 3, '(temp)': 1, '(cowork)': 1 },
      machines: { desk: 22 },
      days: [20, '2026-01-01', '2026-02-09', 21]
    }],
    [{ machine: 'laptop' }, {
      sums: [19, 5, 520, 28720, 52000, 375400, 87, 52, 19, 71, 28, 84],
      models: { [SONNET]: 10250, [HAIKU]: 41320, [OPUS]: 10220, 'Claude-Test': 9220, 'claude-test': 10230 },
      subagentTokens: { [HAIKU]: 31080 },
      subagentCounts: { [SONNET]: 28, [HAIKU]: 28 },
      projects: { 'work/app': 4, 'work/tool': 4, 'play/app': 4, 'play/élan': 4, 'play/Zoo': 3 },
      machines: { laptop: 19 },
      days: [19, '2026-01-01', '2026-02-07', 19]
    }],
    [{ machine: 'Attic' }, {
      sums: [19, 5, 510, 28590, 51000, 368730, 86, 51, 38, 70, 27, 81],
      models: { [SONNET]: 10270, [HAIKU]: 40230, [OPUS]: 10180, 'Claude-Test': 10280, 'claude-test': 9140 },
      subagentTokens: { [HAIKU]: 29970 },
      subagentCounts: { [SONNET]: 27, [HAIKU]: 27 },
      projects: { 'work/app': 4, 'work/tool': 4, 'play/app': 4, 'play/Zoo': 4, 'play/élan': 3 },
      machines: { Attic: 19 },
      days: [19, '2026-01-02', '2026-02-08', 19]
    }],
    [{ machine: 'spare' }, {
      sums: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      models: {},
      subagentTokens: {},
      subagentCounts: {},
      projects: {},
      machines: {},
      days: [0, undefined, undefined, 0]
    }],
    [{ from: '2026-01-05' }, {
      sums: [50, 5, 1350, 74660, 135000, 988590, 231, 135, 50, 185, 72, 216],
      models: { [SONNET]: 29720, [HAIKU]: 107480, [OPUS]: 16580, 'Claude-Test': 27540, 'claude-test': 29690 },
      subagentTokens: { [HAIKU]: 79920 },
      subagentCounts: { [SONNET]: 72, [HAIKU]: 72 },
      projects: { 'work/tool': 11, 'play/élan': 11, 'work/app': 10, 'play/app': 9, 'play/Zoo': 9 },
      machines: { Attic: 17, desk: 17, laptop: 16 },
      days: [36, '2026-01-05', '2026-02-09', 50]
    }],
    [{ to: '2026-01-05' }, {
      sums: [12, 6, 280, 21840, 28000, 187680, 51, 28, 10, 40, 12, 36],
      models: { [OPUS]: 14130, [HAIKU]: 15450, 'claude-test': 2060, [SONNET]: 16330, 'Claude-Test': 2150 },
      subagentTokens: { [HAIKU]: 13320 },
      subagentCounts: { [SONNET]: 12, [HAIKU]: 12 },
      projects: { 'work/tool': 3, 'play/app': 2, 'play/élan': 2, 'work/app': 2, 'play/Zoo': 2, '(cowork)': 1 },
      machines: { Attic: 3, desk: 5, laptop: 4 },
      days: [5, '2026-01-01', '2026-01-05', 12]
    }],
    [{ from: '2026-01-05', to: '2026-01-20' }, {
      sums: [30, 5, 800, 45710, 80000, 596400, 142, 80, 30, 110, 42, 126],
      models: { [SONNET]: 19450, [HAIKU]: 63940, [OPUS]: 6270, 'Claude-Test': 17370, 'claude-test': 19480 },
      subagentTokens: { [HAIKU]: 46620 },
      subagentCounts: { [SONNET]: 42, [HAIKU]: 42 },
      projects: { 'work/tool': 7, 'play/élan': 7, 'work/app': 6, 'play/app': 5, 'play/Zoo': 5 },
      machines: { Attic: 10, desk: 10, laptop: 10 },
      days: [16, '2026-01-05', '2026-01-20', 30]
    }],
    [{ from: '2026-01-05', to: '2026-01-20', tz: 'America/Los_Angeles' }, {
      sums: [28, 5, 770, 40660, 77000, 575040, 132, 77, 29, 105, 42, 126],
      models: { [SONNET]: 7420, [OPUS]: 12280, [HAIKU]: 63940, 'Claude-Test': 17370, 'claude-test': 17420 },
      subagentTokens: { [HAIKU]: 46620 },
      subagentCounts: { [SONNET]: 42, [HAIKU]: 42 },
      projects: { 'work/app': 7, 'work/tool': 6, 'play/app': 5, 'play/Zoo': 5, 'play/élan': 5 },
      machines: { Attic: 10, desk: 9, laptop: 9 },
      days: [16, '2026-01-05', '2026-01-20', 28]
    }],
    [{ tz: 'Asia/Tokyo' }, {
      sums: [60, 7, 1580, 86360, 158000, 1132700, 263, 158, 57, 217, 84, 252],
      models: { [SONNET]: 32920, [HAIKU]: 122930, [OPUS]: 30710, 'Claude-Test': 29690, 'claude-test': 29690 },
      subagentTokens: { [HAIKU]: 93240 },
      subagentCounts: { [SONNET]: 84, [HAIKU]: 84 },
      projects: { 'work/tool': 13, 'work/app': 12, 'play/app': 11, 'play/Zoo': 11, 'play/élan': 11, '(temp)': 1, '(cowork)': 1 },
      machines: { Attic: 19, desk: 22, laptop: 19 },
      days: [40, '2026-01-01', '2026-02-09', 59]
    }],
    [{ from: '2026-01-05', to: '2026-02-01', tz: 'America/Los_Angeles', machine: 'desk', project: 'work/app' }, {
      sums: [3, 1, 90, 730, 9000, 41870, 6, 9, 0, 12, 6, 18],
      models: { [SONNET]: 3160, [HAIKU]: 6660 },
      subagentTokens: { [HAIKU]: 6660 },
      subagentCounts: { [SONNET]: 6, [HAIKU]: 6 },
      projects: { 'work/app': 3 },
      machines: { desk: 3 },
      days: [3, '2026-01-05', '2026-01-30', 3]
    }]
  ];
  const SUMS = ['sessionCount', 'projectCount', 'totalInputTokens', 'totalOutputTokens', 'totalCacheReadTokens',
    'microdollars', 'minutes', 'totalTurns', 'totalToolCalls', 'totalMessages', 'totalSubagentCount', 'subagentMinutes'];

  const tokensOf = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;
  const sessionsBy = (rows, name) => rows.map((row) => [row[name], row.sessionCount]);

  /** Every number of the aggregates added up, at any depth. */
  function addUp(aggregates) {
    const sums = {};
    for (const [name, value] of aggregates.flatMap(Object.entries)) {
      sums[name] = typeof value === 'number' ? (sums[name] ?? 0) + value : addUp([sums[name] ?? {}, value]);
    }
    return sums;
  }

  for (const [query, expected] of SCOPES) {
    it(`totals and charts the sessions of ${JSON.stringify(query)}`, () => {
      const inScope = scopeOf(query);
      const all = totals(db, inScope, { multiplier: MULTIPLIER });
      const projects = projectRows(db, inScope, { multiplier: MULTIPLIER, homeDir: beside('home') });
      const machines = machineRows(db, inScope, { multiplier: MULTIPLIER });
      const days = dailyRows(db, inScope);

      const { projectCount, ...aggregate } = all;
      const inUnits = {
        ...all, microdollars: Math.round(all.totalCost * 1e6), minutes: all.totalDurationMs / 60_000,
        subagentMinutes: all.totalSubagentDurationMs / 60_000
      };
      assert.deepEqual(SUMS.map((name) => inUnits[name]), expected.sums);
      assert.deepEqual(Object.entries(all.tokensByModel).map(([model, t]) => [model, tokensOf(t)]), Object.entries(expected.models));
      assert.deepEqual(Object.entries(all.subagentTokensByModel).map(([model, t]) => [model, tokensOf(t)]), Object.entries(expected.subagentTokens));
      assert.deepEqual(Object.entries(all.subagentCountByModel), Object.entries(expected.subagentCounts));
      assert.equal(all.timeSavedMs, all.totalDurationMs * (MULTIPLIER - 1));
      assert.deepEqual(sessionsBy(projects, 'key'), Object.entries(expected.projects));
      assert.deepEqual(sessionsBy(machines, 'machine'), Object.entries(expected.machines));
      assert.deepEqual([days.length, days[0]?.date, days.at(-1)?.date, days.reduce((n, day) => n + day.sessions, 0)], expected.days);

      // The parts add up to the whole
      for (const rows of [projects, machines]) {
        if (rows.length > 0) assertSame(addUp(rows.map((row) => row.aggregate)), aggregate);
        if (rows.length === 1) assertSameOrder(rows[0].aggregate, aggregate);
      }
      if (days.length > 0) {
        const { sessions, ...charted } = addUp(days.map(({ date, ...day }) => day));
        assertSame(charted, {
          tokens: all.totalInputTokens + all.totalOutputTokens + all.totalCacheReadTokens + all.totalCacheWriteTokens,
          cost: all.totalCost, durationMs: all.totalDurationMs, models: expected.models
        });
      }
    });
  }

  it('gives totals and days in full', () => {
    const inScope = scopeOf({ from: '2026-01-05', to: '2026-02-01', tz: 'America/Los_Angeles', machine: 'desk', project: 'work/app' });
    const haiku = { input: 60, output: 600, cacheRead: 6000, cacheWrite: 0, cost: 0.03258 };
    const aggregate = {
      sessionCount: 3, totalInputTokens: 90, totalOutputTokens: 730, totalCacheReadTokens: 9000, totalCacheWriteTokens: 0,
      totalCost: 0.04187, totalDurationMs: 360_000, totalTurns: 9, totalToolCalls: 0, totalMessages: 12,
      tokensByModel: { [SONNET]: { input: 30, output: 130, cacheRead: 3000, cacheWrite: 0, cost: 0.00929 }, [HAIKU]: haiku },
      subagentTokensByModel: { [HAIKU]: haiku },
      subagentCountByModel: { [SONNET]: 6, [HAIKU]: 6 },
      timeSavedMs: 720_000, totalSubagentCount: 6, totalSubagentDurationMs: 1_080_000
    };
    const options = { multiplier: MULTIPLIER, homeDir: beside('home') };
    assertSameOrder(totals(db, inScope, options), { ...aggregate, projectCount: 1 });
    assertSameOrder(projectRows(db, inScope, options),
      [{ key: 'work/app', name: 'work/app', sessionCount: 3, aggregate, localPath: null, hasBeads: false }]);
    assertSameOrder(machineRows(db, inScope, options), [{ machine: 'desk', sessionCount: 3, aggregate }]);
    assertSame(dailyRows(db, inScope), [
      { date: '2026-01-05', tokens: 2130, cost: 0.00846, sessions: 1, durationMs: 180_000, models: { [SONNET]: 1020, [HAIKU]: 1110 } },
      { date: '2026-01-15', tokens: 4380, cost: 0.01938, sessions: 1, durationMs: 60_000, models: { [SONNET]: 1050, [HAIKU]: 3330 } },
      { date: '2026-01-30', tokens: 3310, cost: 0.01403, sessions: 1, durationMs: 120_000, models: { [SONNET]: 1090, [HAIKU]: 2220 } }
    ]);
  });

  it('says which projects have a folder and beads on this machine', () => {
    const home = beside('home');
    fs.mkdirSync(path.join(home, 'work/app/.beads'), { recursive: true });
    fs.mkdirSync(path.join(home, 'work/tool'), { recursive: true });
    const folders = projectRows(db, scopeOf({}), { multiplier: 1, homeDir: home })
      .map(({ key, localPath, hasBeads }) => [key, localPath, hasBeads]).filter(([, localPath]) => localPath);
    assert.deepEqual(folders.sort(), [
      ['work/app', path.join(home, 'work/app'), true], ['work/tool', path.join(home, 'work/tool'), false]
    ]);
    const [app, tool] = ['work/app', 'work/tool'].map((key) => path.join(home, key));
    assert.deepEqual(projectFolders(db, { homeDir: home }).map(({ key, name, localPath, hasBeads }) => [key, name, localPath, hasBeads]).sort(), [
      ['(cowork)', '(cowork)', null, false], ['(temp)', '(temp)', null, false], ['play/Zoo', 'Zoo', null, false],
      ['play/app', 'play/app', null, false], ['play/élan', 'élan', null, false],
      ['work/app', 'work/app', app, true], ['work/tool', 'tool', tool, false]
    ]);
  });
});

describe('totals over small trees', () => {
  let index;

  beforeEach(createTree);
  afterEach(() => {
    index.close();
    delete config.get().pricing;
    removeTree();
  });

  const inProject = (project, id, at) => ({ ...user(id, at), cwd: `/home/joe/${project}` });
  const allTotals = () => totals(index.db, scopeOf({}), { multiplier: MULTIPLIER });
  const allProjects = () => projectRows(index.db, scopeOf({}), { multiplier: MULTIPLIER, homeDir: beside('home') });

  it('dates a session by the viewer\'s day', async () => {
    session('night', [user('night', 31 * DAY + 2 * 60), reply('m1', 31 * DAY + 2 * 60 + 1)]);
    index = await builtIndex();
    const dates = (tz) => dailyRows(index.db, scopeOf({ tz })).map((day) => day.date);
    assert.deepEqual(dates('UTC'), ['2026-02-01']);
    assert.deepEqual(dates('America/Los_Angeles'), ['2026-01-31']);
  });

  it('counts sessions without a time in the totals and leaves them out of the days', async () => {
    session('dated', [user('dated', 0), reply('m1', 1)]);
    session('undated', [user('undated', null), reply('m2', null)]);
    session('epoch', [user('epoch', -minutes(0) / 60_000), reply('m4', null)]);
    session('nameless', [user(null, null), reply('m3', null, { output: 200 })]);
    index = await builtIndex();
    const { sessionCount, totalOutputTokens, totalMessages, totalDurationMs } = allTotals();
    assert.deepEqual([sessionCount, totalOutputTokens, totalMessages, totalDurationMs], [4, 500, 8, 60_000]);
    assert.deepEqual(dailyRows(index.db, scopeOf({})).map(({ cost, ...day }) => day),
      [{ date: '2026-01-01', tokens: 1110, sessions: 1, durationMs: 60_000, models: { [SONNET]: 1110 } }]);
  });

  it('answers when token totals are too large to add up exactly', async () => {
    const most = 1e12; // of one message
    const usage = { input_tokens: most, cache_read_input_tokens: most, cache_creation_input_tokens: most };
    const replies = (id) => Array.from({ length: 9100 }, (_, n) => reply(`${id}-${n}`, 1, { output: most, usage }));
    for (const id of ['a', 'b']) {
      subagent(session(id, [user(id, 0), ...replies(id)]), 'agent-1', replies(`${id}-agent`));
    }
    index = await builtIndex();
    const max = Number.MAX_SAFE_INTEGER;
    const isMost = ({ input, output, cacheRead, cacheWrite }) =>
      assert.deepEqual([input, output, cacheRead, cacheWrite], [max, max, max, max]);

    for (const sort of ['totalTokens', 'totalCost']) {
      const page = parsePageQuery({ sort });
      const { total, rows } = sessionPage(index.db, scopeOf({}), page, { overrides: {}, multiplier: MULTIPLIER });
      assert.deepEqual([total, rows.map((row) => row.totalTokens)], [2, [4 * max, 4 * max]]);
    }
    const { metrics } = sessionDetail(index.db, 'a', { multiplier: MULTIPLIER });
    isMost(metrics.tokensByModel[SONNET]);
    isMost(metrics.subagentTokensByModel[SONNET]);
    assert.equal(allTotals().totalOutputTokens, 2 * max);
    assert.equal(allProjects()[0].aggregate.tokensByModel[SONNET].output, 2 * max);
    assert.equal(dailyRows(index.db, scopeOf({}))[0].tokens, 8 * max);
  });

  it('plots no more than the time a session can have been at, whatever its transcript says', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    for (const [i, timestamp] of ['0001-01-01T00:00:00Z', '9999-12-31T00:00:00Z', '+275760-09-13T00:00:00Z'].entries()) {
      session(`odd-${i}`, [{ ...user(`odd-${i}`, 0), timestamp }, { ...reply(`m-odd-${i}`, 1), timestamp }]);
    }
    index = await builtIndex();

    const days = dailyRows(index.db, scopeOf({}));

    assert.equal(allTotals().sessionCount, 4);
    assert.deepEqual(days.map((day) => day.date), ['2026-01-01']);
    assert.equal(usagePoints(days, scopeOf({}).range, minutes(DAY)).points.length, 2);
  });

  it('lists level projects and models as they are found, a winner in the place of its first copy', async () => {
    const write = (id, project, model, options) =>
      session(id, [inProject(project, id, 0), reply(`m-${id}`, 1, { model })], { project: `-home-joe-${project}`, ...options });
    write('newer', 'beta', HAIKU, { mtime: 9 });
    write('older', 'beta', SONNET, { mtime: 5 });
    write('b-2', 'alpha', HAIKU, { machine: 'laptop' });
    write('b-1', 'alpha', HAIKU, { machine: 'laptop' });
    write('z-1', 'zeta', OPUS, {});
    write('z-2', 'zeta', OPUS, {});
    // The local machine's copy wins, but the other machine is read first
    write('z-1', 'zeta', OPUS, { machine: 'attic' });
    index = await builtIndex();
    assert.deepEqual(allProjects().map((p) => [p.key, p.sessionCount, Object.keys(p.aggregate.tokensByModel)]),
      [['zeta', 2, [OPUS]], ['beta', 2, [HAIKU, SONNET]], ['alpha', 2, [HAIKU]]]);
    assert.deepEqual(Object.entries(allTotals().tokensByModel).map(([model, t]) => [model, t.output]),
      [[OPUS, 200], [HAIKU, 300], [SONNET, 100]]);
  });

  it('gives projects a folder even when all their sessions are copies that lost', async () => {
    session('a', [inProject('work/app', 'a', 0), reply('m1', 1)]);
    session('a', [inProject('work/moved', 'a', 0), reply('m1', 1)], { machine: 'laptop' });
    fs.mkdirSync(path.join(beside('home'), 'work/moved/.beads'), { recursive: true });
    index = await builtIndex();
    assert.deepEqual(allProjects().map((p) => p.key), ['work/app']);
    assert.deepEqual(projectFolders(index.db, { homeDir: beside('home') }), [
      { key: 'work/app', name: 'app', localPath: null, hasBeads: false },
      { key: 'work/moved', name: 'moved', localPath: path.join(beside('home'), 'work/moved'), hasBeads: true }
    ]);
  });

  it('has no machine rows for a single source without a name', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    index = openIndex({ path: ':memory:', codeFingerprint: 'test' });
    const [{ projectsDir }] = sourcesOnDisk();
    await refreshIndex(index, { sources: [{ machine: null, projectsDir }] });
    assert.deepEqual(machineRows(index.db, scopeOf({}), { multiplier: MULTIPLIER }), []);
    assert.deepEqual(allProjects().map((p) => p.sessionCount), [1]);
  });

  it('counts each losing copy once, under the machine that won in the end', async () => {
    const copy = (id, machine, options) =>
      session(id, [user(id, 0), reply(`m-${id}`, 1)], { machine, ...options });
    // attic loses to bench, which has the newest session, and both lose to the local machine
    for (const machine of ['attic', 'bench', LOCAL]) copy('everywhere', machine);
    copy('new', 'bench');
    session('newest', [user('newest', 50), reply('m-newest', 51)], { machine: 'bench' });
    copy('twice', LOCAL);
    copy('twice', LOCAL, { project: '-elsewhere' });
    copy('new', LOCAL);
    copy('remote', 'attic');
    copy('remote', 'bench');
    index = await builtIndex();
    assert.deepEqual(duplicateRows(index.db), [
      { machine: 'bench', shadowedBy: LOCAL, sessionCount: 2 },
      { machine: 'attic', shadowedBy: 'bench', sessionCount: 1 },
      { machine: 'attic', shadowedBy: LOCAL, sessionCount: 1 }
    ]);
  });

  it('is empty without sessions or copies', async () => {
    index = await builtIndex();
    assertSameOrder(allTotals(), {
      sessionCount: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      totalCost: 0, totalDurationMs: 0, totalTurns: 0, totalToolCalls: 0, totalMessages: 0, tokensByModel: {},
      subagentTokensByModel: {}, subagentCountByModel: {}, timeSavedMs: 0, totalSubagentCount: 0,
      totalSubagentDurationMs: 0, projectCount: 0
    });
    for (const rows of [allProjects(), projectFolders(index.db), duplicateRows(index.db), dailyRows(index.db, scopeOf({}))]) {
      assert.deepEqual(rows, []);
    }
  });

  // --- Cases with round numbers: input tokens are free, and an output token costs a dollar ---

  const perDollar = (model) => [model, { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }];
  const using = (id, at, model, input, output, cached = {}) => reply(id, at, {
    model, output,
    usage: { input_tokens: input, cache_read_input_tokens: cached.read ?? 0, cache_creation_input_tokens: cached.write ?? 0 }
  });
  const tokens = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost: output });

  /** An index of the tree, with those prices. */
  async function pricedIndex() {
    config.get().pricing = Object.fromEntries([SONNET, OPUS, HAIKU, 'constructor'].map(perDollar));
    index = await builtIndex();
  }

  it('adds up tokens by model over sessions, those of subagents included', async () => {
    const one = session('one', [user('one', 0), using('m1', 1, OPUS, 3000, 1000)]);
    subagent(one, 'agent-1', [using('m2', 1, SONNET, 2000, 1000)]);
    session('two', [user('two', 0), using('m3', 1, HAIKU, 1000, 500)]);
    await pricedIndex();
    const all = allTotals();
    assert.deepEqual(all.tokensByModel, { [OPUS]: tokens(3000, 1000), [SONNET]: tokens(2000, 1000), [HAIKU]: tokens(1000, 500) });
    assert.deepEqual([all.totalInputTokens, all.totalOutputTokens, all.totalCost], [6000, 2500, 2500]);
  });

  /** Write a session whose subagents each use one of the models, 500 tokens in and 200 out. */
  function withSubagents(id, ...models) {
    const main = session(id, [user(id, 0), using(`m-${id}`, 1, OPUS, 100, 50)]);
    for (const [i, model] of models.entries()) subagent(main, `agent-${i}`, [using(`a-${id}-${i}`, 1, model, 500, 200)]);
  }

  it('adds up the subagents of every session', async () => {
    withSubagents('one', SONNET, SONNET, HAIKU);
    withSubagents('two', SONNET);
    withSubagents('three');
    await pricedIndex();
    assert.equal(allTotals().totalSubagentCount, 4);
  });

  it('adds up subagents by model over sessions', async () => {
    withSubagents('one', SONNET, SONNET, HAIKU);
    withSubagents('two', SONNET);
    await pricedIndex();
    assert.deepEqual(allTotals().subagentCountByModel, { [SONNET]: 3, [HAIKU]: 1 });
  });

  it('adds up the tokens of subagents by model over sessions, without models only the main session used', async () => {
    withSubagents('one', SONNET);
    withSubagents('two', HAIKU, SONNET);
    await pricedIndex();
    assert.deepEqual(allTotals().subagentTokensByModel, { [SONNET]: tokens(1000, 400), [HAIKU]: tokens(500, 200) });
  });

  it('lists the models of subagents in the order subagents used them, not the main sessions', async () => {
    const one = session('one', [user('one', 0), using('m1', 1, HAIKU, 1, 1)], { mtime: 9 });
    subagent(one, 'agent-1', [using('m2', 1, SONNET, 1, 1)]);
    const two = session('two', [user('two', 0)]);
    subagent(two, 'agent-1', [using('m3', 1, HAIKU, 1, 1)]);
    await pricedIndex();
    const all = allTotals();
    assert.deepEqual(Object.keys(all.tokensByModel), [HAIKU, SONNET]);
    assert.deepEqual(Object.keys(all.subagentTokensByModel), [SONNET, HAIKU]);
    assert.deepEqual(Object.keys(all.subagentCountByModel), [SONNET, HAIKU]);
  });

  it('has no subagents in total when no session has any', async () => {
    withSubagents('one');
    await pricedIndex();
    const { totalSubagentCount, totalSubagentDurationMs, subagentTokensByModel, subagentCountByModel } = allTotals();
    assert.deepEqual([totalSubagentCount, totalSubagentDurationMs, subagentTokensByModel, subagentCountByModel], [0, 0, {}, {}]);
  });

  const costing = (id, project, dollars, machine = LOCAL) =>
    session(id, [inProject(project, id, 0), using(`m-${id}`, 1, SONNET, 0, dollars)], { machine });

  it('groups projects by key across machines, largest first, with their folder on this machine', async () => {
    costing('1', 'work/app', 2, 'attic');
    costing('2', 'work/app', 3, 'bench');
    costing('3', 'work/other', 1, 'attic');
    const folder = path.join(beside('home'), 'work/app');
    fs.mkdirSync(folder, { recursive: true });
    await pricedIndex();
    assert.deepEqual(allProjects().map((p) => [p.key, p.name, p.sessionCount, p.aggregate.totalCost, p.localPath]),
      [['work/app', 'app', 2, 5, folder], ['work/other', 'other', 1, 1, null]]);
  });

  it('says which projects have a .beads folder', async () => {
    for (const [id, project] of [['1', 'work/tracked'], ['2', 'work/app'], ['3', 'work/gone']]) costing(id, project, 1);
    fs.mkdirSync(path.join(beside('home'), 'work/tracked/.beads'), { recursive: true });
    fs.mkdirSync(path.join(beside('home'), 'work/app'), { recursive: true });
    await pricedIndex();
    assert.deepEqual(Object.fromEntries(allProjects().map((p) => [p.key, p.hasBeads])),
      { 'work/tracked': true, 'work/app': false, 'work/gone': false });
  });

  it('adds up each machine, in order of name', async () => {
    const first = costing('1', 'work/app', 1, 'zeta');
    for (const name of ['agent-1', 'agent-2']) subagent(first, name, [user('1', 0)]);
    costing('2', 'work/app', 1, 'alpha');
    costing('3', 'work/app', 4, 'zeta');
    await pricedIndex();
    assert.deepEqual(machineRows(index.db, scopeOf({}), { multiplier: MULTIPLIER })
      .map((m) => [m.machine, m.sessionCount, m.aggregate.totalCost, m.aggregate.totalSubagentCount]),
    [['alpha', 1, 1, 0], ['zeta', 2, 5, 2]]);
  });

  it('has no duplicates when machines share no session id', async () => {
    costing('1', 'work/app', 1, 'attic');
    costing('2', 'work/app', 1, 'bench');
    await pricedIndex();
    assert.deepEqual(duplicateRows(index.db), []);
  });

  it('counts the sessions each machine lost to another, most first', async () => {
    for (const id of ['1', '2']) costing(id, 'work/app', 1, 'stale');
    costing('3', 'work/app', 1, 'other');
    for (const id of ['1', '2', '3']) costing(id, 'work/app', 1);
    await pricedIndex();
    assert.deepEqual(duplicateRows(index.db), [
      { machine: 'stale', shadowedBy: LOCAL, sessionCount: 2 }, { machine: 'other', shadowedBy: LOCAL, sessionCount: 1 }
    ]);
  });

  it('sums the sessions that started on each UTC day, oldest day first', async () => {
    session('later', [user('later', DAY), using('m1', DAY + 1, OPUS, 1, 0)]);
    session('first', [user('first', 0), using('m2', 1, OPUS, 1, 2, { read: 3, write: 4 }), using('m3', 1, HAIKU, 5, 0)]);
    session('last-minute', [user('last-minute', DAY - 1), using('m4', DAY + 2, OPUS, 7, 3)]);
    await pricedIndex();
    assert.deepEqual(dailyRows(index.db, scopeOf({})), [
      { date: '2026-01-01', tokens: 25, cost: 5, sessions: 2, durationMs: 240_000, models: { [HAIKU]: 5, [OPUS]: 20 } },
      { date: '2026-01-02', tokens: 1, cost: 0, sessions: 1, durationMs: 60_000, models: { [OPUS]: 1 } }
    ]);
  });

  it('puts sessions of two UTC days on one day of the viewer', async () => {
    session('evening', [user('evening', DAY - 60), using('m1', DAY - 60, OPUS, 1, 0)]);
    session('night', [user('night', DAY + 120), using('m2', DAY + 120, OPUS, 2, 0)]);
    await pricedIndex();
    assert.deepEqual(dailyRows(index.db, scopeOf({ tz: 'America/Los_Angeles' })).map((day) => [day.date, day.tokens]), [['2026-01-01', 3]]);
  });

  it('counts a model named after a built-in object property like any other', async () => {
    session('one', [user('one', 0), using('m1', 1, 'constructor', 3, 0)]);
    session('two', [user('two', 0), using('m2', 1, 'constructor', 4, 0)]);
    await pricedIndex();
    assert.deepEqual(dailyRows(index.db, scopeOf({}))[0].models, { constructor: 7 });
  });
});

describe('the session table over small trees', () => {
  let index;

  beforeEach(() => {
    createTree();
    index = undefined;
  });
  afterEach(() => {
    index.close();
    removeTree();
  });

  /** The page a query asks for, of an index built from the tree as it is at the first call. */
  async function ask(query = {}, overrides = overridesOf({})) {
    index ??= await builtIndex();
    return sessionPage(index.db, scopeOf(query), parsePageQuery(query), { overrides, multiplier: MULTIPLIER });
  }

  const ids = async (query, overrides) => (await ask(query, overrides)).rows.map((row) => row.sessionId);
  const titled = (id, title) => session(id, [user(id, 0, title), reply(`m-${id}`, 1)]);

  for (const dir of ['asc', 'desc']) {
    it(`pages tied rows by ascending session id when sorting ${dir}`, async () => {
      for (const id of ['d', 'a', 'e', 'c', 'b']) titled(id, 'All the same');
      const pages = [];
      for (const offset of ['0', '2', '4']) pages.push(await ids({ sort: 'totalCost', dir, offset, limit: '2' }));
      assert.deepEqual(pages, [['a', 'b'], ['c', 'd'], ['e']]);
    });
  }

  it('sorts newest first by default', async () => {
    session('old', [user('old', 0)]);
    session('new', [user('new', 5)]);
    assert.deepEqual(await ids(), ['new', 'old']);
  });

  it('sorts numbers by value', async () => {
    const replies = (id, count) => Array.from({ length: count }, (_, i) => reply(`${id}-${i}`, i));
    session('a', [user('a', 0), ...replies('a', 9)]);
    session('b', [user('b', 0), ...replies('b', 10)]);
    assert.deepEqual(await ids({ sort: 'turnCount', dir: 'asc' }), ['a', 'b']);
  });

  it('sorts text ignoring case', async () => {
    titled('1', 'cherry pie');
    titled('2', 'Banana split');
    titled('3', 'apple crumble');
    assert.deepEqual(await ids({ sort: 'summary', dir: 'asc' }), ['3', '2', '1']);
  });

  it('sorts missing values lowest', async () => {
    session('zero', [user('zero', 0, 'A thing without usage'), reply('m1', 1, { usage: null })]);
    writeHistory('desk', [typed('none', 'thing one', 1), typed('null', 'thing two', 1)]);
    assert.deepEqual(await ids({ q: 'thing', sort: 'totalCost', dir: 'asc' }), ['none', 'null', 'zero']);
    assert.deepEqual(await ids({ q: 'thing', sort: 'totalCost', dir: 'desc' }), ['zero', 'none', 'null']);
    assert.deepEqual(await ids({ q: 'thing', sort: 'machine', dir: 'desc' }), ['zero', 'none', 'null']);
  });

  function writeSearchable() {
    titled('by-summary', 'Fix the Needle');
    session('by-name', [user('by-name', 0), { type: 'custom-title', customTitle: 'NEEDLE work' }]);
    session('by-NeedLe-id', [user('by-NeedLe-id', 0, 'Named by its id alone')]);
    titled('by-history', 'Something else, at more length');
    titled('unmatched', 'Nothing to see here');
    writeHistory('desk', [typed('by-history', 'a needle in here', 1)]);
  }

  it('matches q on summary, session name, session id and history text, ignoring case', async () => {
    writeSearchable();
    assert.deepEqual((await ids({ q: 'nEEdle' })).sort(), ['by-NeedLe-id', 'by-history', 'by-name', 'by-summary']);
  });

  it('matches q as literal text', async () => {
    titled('1', 'at 50%_a done');
    titled('2', 'at 50xxa done');
    titled('3', '50%ba is not it');
    assert.deepEqual(await ids({ q: '50%_a' }), ['1']);
  });

  it('ignores the case of accented letters', async () => {
    titled('1', 'CAFÉ opening hours');
    assert.deepEqual(await ids({ q: 'é' }), ['1']);
  });

  it('keeps only WIP sessions when asked', async () => {
    for (const id of ['a', 'b', 'c']) titled(id, 'All the same');
    assert.deepEqual(await ids({ status: 'wip' }, overridesOf({ a: { status: 'wip' }, b: { status: 'complete' } })), ['a']);
  });

  it('counts every match in the total, not only those on the page', async () => {
    writeSearchable();
    const { total, rows } = await ask({ q: 'needle', limit: '1', offset: '1' });
    assert.deepEqual([total, rows.length], [4, 1]);
  });

  it('never returns the history text', async () => {
    writeSearchable();
    const { total, rows } = await ask({ q: 'a needle in here' });
    assert.equal(total, 1);
    assert.doesNotMatch(JSON.stringify(rows), /a needle in here/);
  });

  const inProject = (project, id, at, options) =>
    session(id, [{ ...user(id, at), cwd: `/home/joe/${project}` }], { project: project.replaceAll('/', '-'), ...options });

  it('credits the local machine with a session that two machines hold', async () => {
    inProject('work/app', '1', 0, { machine: 'attic' });
    inProject('work/other', '2', 0, { machine: 'attic' });
    inProject('work/other', '2', 1, { machine: LOCAL });
    const { rows } = await ask({ sort: 'machine', dir: 'asc' });
    assert.deepEqual(rows.map((row) => [row.sessionId, row.machine]), [['1', 'attic'], ['2', LOCAL]]);
  });

  it('composes project, machine and range filters', async () => {
    inProject('work/app', '1', 80 * DAY, { machine: 'attic' });
    inProject('work/app', '2', 80 * DAY, { machine: 'bench' });
    inProject('work/other', '3', 0, { machine: 'attic' });
    assert.deepEqual(await ids({ project: 'work/app', machine: 'bench' }), ['2']);
    assert.deepEqual(await ids({ from: '2026-03-01', to: '2026-03-31' }), ['1', '2']);
    assert.deepEqual(await ids({ project: 'work/app', to: '2026-02-28' }), []);
  });

  it('keeps only sessions of the project', async () => {
    inProject('a', '1', 0);
    inProject('b', '2', 0);
    inProject('a', '3', 0);
    assert.deepEqual(await ids({ project: 'a' }), ['1', '3']);
  });

  it('keeps every session when no project is named', async () => {
    inProject('a', '1', 0);
    inProject('b', '2', 0);
    for (const query of [{}, { project: '' }]) assert.deepEqual(await ids(query), ['1', '2']);
  });

  it('applies a project and a range together', async () => {
    inProject('a', '1', 59 * DAY);
    inProject('a', '2', 212 * DAY);
    inProject('b', '3', 212 * DAY);
    assert.deepEqual(await ids({ project: 'a', from: '2026-08-01', to: '2026-08-31' }), ['2']);
  });

  it('keeps only sessions of the machine', async () => {
    inProject('a', '1', 0, { machine: 'attic' });
    inProject('a', '2', 0, { machine: 'bench' });
    assert.deepEqual(await ids({ machine: 'attic' }), ['1']);
  });

  it('keeps every session when no machine is named', async () => {
    inProject('a', '1', 0, { machine: 'attic' });
    inProject('a', '2', 0, { machine: 'bench' });
    for (const query of [{}, { machine: '' }]) assert.deepEqual(await ids(query), ['1', '2']);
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
