const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { openIndex } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const {
  scopeOf, sessionPage, sessionDetail, totals, projectRows, projectFolders, machineRows, duplicateRows, dailyRows
} = require('./index-queries');
const { parsePageQuery } = require('./session-page');
const timerange = require('./timerange');
const { usagePoints } = require('./usage-points');
const { DAY, MULTIPLIER, overridesOf, assertSameOrder, writeHistory, builtIndex, typed } = require('./query-harness');
const {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, beside, createTree, removeTree, session, subagent,
  sourcesOnDisk
} = require('./transcript-tree');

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
    const add = (id, project, model, options) =>
      session(id, [inProject(project, id, 0), reply(`m-${id}`, 1, { model })], { project: `-home-joe-${project}`, ...options });
    add('newer', 'beta', HAIKU, { mtime: 9 });
    add('older', 'beta', SONNET, { mtime: 5 });
    add('b-2', 'alpha', HAIKU, { machine: 'laptop' });
    add('b-1', 'alpha', HAIKU, { machine: 'laptop' });
    add('z-1', 'zeta', OPUS, {});
    add('z-2', 'zeta', OPUS, {});
    // The local machine's copy wins, but the other machine is read first
    add('z-1', 'zeta', OPUS, { machine: 'attic' });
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
