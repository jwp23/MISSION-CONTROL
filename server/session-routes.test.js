/**
 * The full response of every session route, over one tree of transcripts from two machines.
 * Only what the HTTP API promises is asserted, so the tests hold however sessions are stored.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getJson, scratchServer, startServer, stopServer } = require('./test-server');
const { SONNET, OPUS, HAIKU, minutes, user, reply, write, subagentPath } = require('./transcript-tree');

// The server's clock stands here, so that an open-ended chart ends on a known day
const NOW = '2026-08-15T12:00:00Z';
// Dollars per token, so that a cost is a multiple of its token count
const RATE = { [SONNET]: 1, [OPUS]: 2, [HAIKU]: 3 };
const MULTIPLIER = 8;
const LA = 'tz=America%2FLos_Angeles';
const JUNE = 'from=2026-06-01&to=2026-06-30';

const ms = (time) => Date.parse(time);
const minuteOf = (time) => (ms(time) - minutes(0)) / 60_000;
const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);

// --- What each session holds ---

/** Token counts are [input, output, cache read, cache write]; `models` includes the subagents' share. */
function facts(sessionId, machine, projectName, first, last, durationMs, models, more = {}) {
  const projectKey = projectName === '(cowork)' ? projectName : `work/${projectName}`;
  return {
    sessionId, machine, projectName, projectKey, first: ms(first), last: ms(last), durationMs, models,
    turns: 1, tools: 0, messages: 2, sessionName: null, ...more
  };
}

const MAIN = facts('s-main', 'desk', 'app', '2026-03-10T12:00:00Z', '2026-03-10T12:01:00Z', 90_000,
  { [SONNET]: [10, 20, 30, 40], [OPUS]: [1, 2, 3, 4], [HAIKU]: [2, 3, 4, 5] }, {
    summary: 'Rebuild the session index as a SQLite file', sessionName: 'Index work', turns: 3, tools: 3, messages: 5,
    subagents: {
      count: 2, durationMs: 120_000, countByModel: { [SONNET]: 1, [OPUS]: 1, [HAIKU]: 1 },
      models: { [OPUS]: [1, 2, 3, 4], [HAIKU]: [2, 3, 4, 5] }
    }
  });
const SHARED = facts('s-shared', 'desk', 'app', '2026-05-05T09:00:00Z', '2026-05-05T09:01:00Z', 60_000,
  { [SONNET]: [6, 6, 6, 6] }, { summary: 'Compare the two machines', turns: 2, messages: 3 });
const FIRST = facts('s-first', 'laptop', 'app', '2026-04-01T10:00:00Z', '2026-04-01T10:01:00Z', 60_000,
  { [SONNET]: [10, 10, 10, 10] }, { summary: 'Draft the paging design for the session table' });
// Starts with the copy of s-first's reply, which stays with s-first
const RESUMED = facts('s-resumed', 'desk', 'app', '2026-04-01T10:01:00Z', '2026-04-02T10:01:00Z', 30_000,
  { [SONNET]: [20, 20, 20, 20] }, { summary: 'Carry on with the design' });
const LATE = facts('s-late', 'laptop', 'app', '2026-07-01T02:00:00Z', '2026-07-01T02:01:00Z', 60_000,
  { [HAIKU]: [1, 1, 1, 1] }, { summary: 'Tidy up after midnight' });
const tool = (n, first, last) => facts(`t${n}`, 'laptop', 'tool', first, last, 60_000,
  { [OPUS]: [n, 2 * n, 3 * n, 4 * n] }, { summary: `Sharpen tool number ${n}` });
const T1 = tool(1, '2026-01-31T10:00:00Z', '2026-01-31T10:01:00Z');
const T2 = tool(2, '2026-02-10T10:00:00Z', '2026-02-10T10:01:00Z');
const T3 = tool(3, '2026-08-01T03:00:00Z', '2026-08-01T03:01:00Z');
const COWORK = facts('s-cowork', 'desk', '(cowork)', '2026-06-15T15:00:00Z', '2026-06-15T15:01:00Z', 60_000,
  { [SONNET]: [7, 7, 7, 7] }, { summary: 'Tidy the meeting notes', sessionName: 'Note tidying', source: 'cowork' });

const APP = [MAIN, SHARED, FIRST, RESUMED, LATE];
const TOOL = [T1, T2, T3];
const DESK = [MAIN, SHARED, RESUMED, COWORK];
const LAPTOP = [FIRST, LATE, ...TOOL];
const ALL = [...APP, ...TOOL, COWORK];

// --- The tree ---

function replyLine(model, id, time, counts, { tools = 0 } = {}) {
  const [input, output, cacheRead, cacheWrite] = counts;
  return reply(id, minuteOf(time), {
    model, tools, output,
    usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite }
  });
}

/** Write one main transcript of the mirror; its modification time is its session's start. */
function transcript(root, s, lines) {
  const cwd = `/home/tester/work/${s.projectName}`;
  const file = path.join(root, 'mirror', s.machine, 'claude-code', 'projects', cwd.replaceAll('/', '-'), `${s.sessionId}.jsonl`);
  return write(file, lines.map((line) => (line.type === 'user' ? { ...line, cwd } : line)), minuteOf(new Date(s.first)));
}

/** A request and its reply a minute later. */
function exchange(s, text, replyId, model = Object.keys(s.models)[0]) {
  return [
    user(s.sessionId, minuteOf(new Date(s.first)), text),
    replyLine(model, replyId, new Date(s.first + 60_000), s.models[model])
  ];
}

/** Writes the tree and returns the path of each session's main transcript. */
function writeTree(root) {
  const files = {};
  const add = (s, lines) => { files[s.sessionId] = transcript(root, s, lines); };

  const mainReply = replyLine(SONNET, 'main-1', '2026-03-10T12:01:00Z', MAIN.models[SONNET], { tools: 2 });
  add(MAIN, [
    { type: 'custom-title', sessionId: 's-main', customTitle: 'Index work' },
    user('s-main', minuteOf('2026-03-10T12:00:00Z'), 'Rebuild the session index'),
    mainReply,
    { type: 'system', subtype: 'turn_duration', durationMs: 90_000 }
  ]);
  // The newer subagent repeats the main session's reply
  write(subagentPath(files['s-main'], 'agent-a'), [
    mainReply,
    user('s-main', minuteOf('2026-03-10T12:02:00Z'), 'Check the schema'),
    replyLine(OPUS, 'agent-a-1', '2026-03-10T12:03:00Z', MAIN.models[OPUS], { tools: 1 })
  ], minuteOf('2026-03-10T12:03:00Z'));
  write(subagentPath(files['s-main'], 'agent-b'),
    [replyLine(HAIKU, 'agent-b-1', '2026-03-10T12:02:00Z', MAIN.models[HAIKU])], minuteOf('2026-03-10T12:02:00Z'));

  const sharedReply = replyLine(SONNET, 'shared-1', '2026-05-05T09:01:00Z', [5, 5, 5, 5]);
  const sharedStart = user('s-shared', minuteOf('2026-05-05T09:00:00Z'), SHARED.summary);
  add(SHARED, [sharedStart, sharedReply, replyLine(SONNET, 'shared-2', '2026-05-05T09:01:00Z', [1, 1, 1, 1])]);
  // The other machine's copy went further, and still loses to the local one
  transcript(root, { ...SHARED, machine: 'laptop' },
    [sharedStart, sharedReply, replyLine(SONNET, 'shared-3', '2026-05-05T11:00:00Z', [100, 100, 100, 100])]);

  const firstLines = exchange(FIRST, 'Draft the paging design', 'first-1');
  add(FIRST, firstLines);
  add(RESUMED, [
    firstLines[1],
    user('s-resumed', minuteOf('2026-04-02T10:00:00Z'), RESUMED.summary),
    replyLine(SONNET, 'resumed-1', '2026-04-02T10:01:00Z', RESUMED.models[SONNET]),
    { type: 'system', subtype: 'turn_duration', durationMs: 30_000 }
  ]);
  for (const s of [LATE, ...TOOL]) add(s, exchange(s, s.summary, `${s.sessionId}-1`));

  const coworkOrg = path.join(root, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions', 'account', 'org');
  files['s-cowork'] = write(path.join(coworkOrg, 'cowork01', '.claude', 'projects', 'session', 's-cowork.jsonl'),
    exchange(COWORK, COWORK.summary, 'cowork-1'), minuteOf('2026-06-15T15:00:00Z'));
  fs.writeFileSync(path.join(coworkOrg, 'local_cowork01.json'),
    JSON.stringify({ sessionId: 'local_cowork01-rest', title: 'Note tidying' }));
  return files;
}

function writeHistory(root, machine, entries) {
  fs.writeFileSync(path.join(root, 'mirror', machine, 'claude-code', 'history.jsonl'),
    entries.map((entry) => JSON.stringify(entry)).join('\n'));
}

const HISTORY_ONLY_AT = ms('2026-03-01T12:00:00Z');
const UPDATED_AT = '2026-08-02T00:00:00.000Z';
const STATE = {
  's-main': { status: 'wip', note: 'finish it' },
  's-late': { status: 'wip', note: '', summary: 'Night shift' },
  's-first': { summary: 'Paging design' },
  t1: { status: 'complete', note: 'sharp' },
  'history-only': { status: 'wip', note: 'no transcript' },
  'no-such-session': { status: 'wip', note: '' }
};

// --- Expected responses ---

const tokenTotal = (s) => sum(Object.values(s.models).flat());
const costOf = (model, counts) => RATE[model] * sum(counts);
const cost = (s) => sum(Object.entries(s.models).map(([model, counts]) => costOf(model, counts)));

/** Token totals by model over several [model, counts] pairs, as every route words them. */
function byModel(pairs) {
  const totals = {};
  for (const [model, counts] of pairs) {
    totals[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const [input, output, cacheRead, cacheWrite] = counts;
    const added = { input, output, cacheRead, cacheWrite, cost: costOf(model, counts) };
    for (const field of Object.keys(added)) totals[model][field] += added[field];
  }
  return totals;
}

const countTotals = (sessions, field) => sum(sessions.map((s) => sum(Object.values(s.models).map((c) => c[field]))));

function aggregate(sessions) {
  const countByModel = {};
  for (const [model, n] of sessions.flatMap((s) => Object.entries(s.subagents?.countByModel ?? {}))) {
    countByModel[model] = (countByModel[model] ?? 0) + n;
  }
  return {
    sessionCount: sessions.length,
    totalInputTokens: countTotals(sessions, 0),
    totalOutputTokens: countTotals(sessions, 1),
    totalCacheReadTokens: countTotals(sessions, 2),
    totalCacheWriteTokens: countTotals(sessions, 3),
    totalCost: sum(sessions.map(cost)),
    totalDurationMs: sum(sessions.map((s) => s.durationMs)),
    totalTurns: sum(sessions.map((s) => s.turns)),
    totalToolCalls: sum(sessions.map((s) => s.tools)),
    totalMessages: sum(sessions.map((s) => s.messages)),
    tokensByModel: byModel(sessions.flatMap((s) => Object.entries(s.models))),
    subagentTokensByModel: byModel(sessions.flatMap((s) => Object.entries(s.subagents?.models ?? {}))),
    subagentCountByModel: countByModel,
    timeSavedMs: sum(sessions.map((s) => s.durationMs * (MULTIPLIER - 1))),
    totalSubagentCount: sum(sessions.map((s) => s.subagents?.count ?? 0)),
    totalSubagentDurationMs: sum(sessions.map((s) => s.subagents?.durationMs ?? 0))
  };
}

const timeSaved = (s) => ({
  sessionDurationMs: s.durationMs,
  estimatedManualMs: s.durationMs * MULTIPLIER,
  timeSavedMs: s.durationMs * (MULTIPLIER - 1),
  multiplier: MULTIPLIER
});

/** A row of the session table. */
function row(s) {
  const state = STATE[s.sessionId];
  return {
    sessionId: s.sessionId,
    sessionName: s.sessionName,
    summary: state?.summary ?? s.summary,
    primaryModel: Object.keys(s.models)[0],
    models: Object.keys(s.models),
    firstTimestamp: s.first,
    lastTimestamp: s.last,
    totalTokens: tokenTotal(s),
    totalCost: cost(s),
    durationMs: s.durationMs,
    turnCount: s.turns,
    toolCallCount: s.tools,
    ...(s.subagents && { subagentCount: s.subagents.count }),
    timeSaved: timeSaved(s),
    status: state?.status ?? null,
    statusNote: state?.note ?? null,
    machine: s.machine,
    projectKey: s.projectKey,
    projectName: s.projectName,
    ...(s.source && { source: s.source })
  };
}

const page = (...sessions) => ({ total: sessions.length, rows: sessions.map(row) });

const HISTORY_ONLY_ROW = {
  sessionId: 'history-only', summary: 'walrus notes', project: '/home/tester/work/app',
  firstTimestamp: HISTORY_ONLY_AT, status: 'wip', statusNote: 'no transcript'
};

/** One session as /api/sessions/:id gives it, without the parts that depend on where the tree is. */
function detail(s) {
  const cowork = s.source === 'cowork';
  return {
    sessionId: s.sessionId,
    sessionName: s.sessionName,
    cwd: cowork ? null : `/home/tester/work/${s.projectName}`,
    summary: s.summary,
    firstTimestamp: s.first,
    lastTimestamp: s.last,
    models: Object.keys(s.models),
    primaryModel: Object.keys(s.models)[0],
    metrics: {
      totalInputTokens: countTotals([s], 0),
      totalOutputTokens: countTotals([s], 1),
      totalCacheReadTokens: countTotals([s], 2),
      totalCacheWriteTokens: countTotals([s], 3),
      totalCost: cost(s),
      totalDurationMs: s.durationMs,
      turnCount: s.turns,
      toolCallCount: s.tools,
      messageCount: s.messages,
      tokensByModel: byModel(Object.entries(s.models)),
      ...(s.subagents && {
        subagentDurationMs: s.subagents.durationMs,
        subagentTokensByModel: byModel(Object.entries(s.subagents.models)),
        subagentCountByModel: s.subagents.countByModel
      })
    },
    timeSaved: timeSaved(s),
    ...(s.subagents && { subagentCount: s.subagents.count }),
    machine: s.machine,
    projectKey: s.projectKey,
    projectName: s.projectName,
    encodedPath: cowork ? null : `-home-tester-work-${s.projectName}`,
    modified: new Date(s.first).toISOString(),
    ...(cowork && { source: 'cowork' })
  };
}

/** What a chart or a month adds up over sessions. */
const totals = (sessions) => ({
  tokens: sum(sessions.map(tokenTotal)),
  cost: sum(sessions.map(cost)),
  sessions: sessions.length,
  durationMs: sum(sessions.map((s) => s.durationMs))
});

function usage(sessions) {
  const models = {};
  for (const [model, counts] of sessions.flatMap((s) => Object.entries(s.models))) {
    models[model] = (models[model] ?? 0) + sum(counts);
  }
  return { ...totals(sessions), models };
}

const day = (date, ...sessions) => ({ date, ...usage(sessions) });
const month = (name, ...sessions) => ({ month: name, ...totals(sessions) });

const dateAfter = (date, days) => new Date(ms(date) + days * 86_400_000).toISOString().slice(0, 10);

/** A chart point from `start` to `end`; `partial` is the covered part, when not all of it is. */
const point = (start, end, sessions = [], partial = false) => ({ start, end, partial, ...usage(sessions) });

/** `count` consecutive points of `length` days, with the sessions of those that have any. */
const points = (from, count, length, used) => Array.from({ length: count }, (_, i) => {
  const start = dateAfter(from, i * length);
  return point(start, dateAfter(start, length - 1), used[start]);
});

/** The weeks from that of 2026-01-31 to that of NOW, which is not over yet. */
function weeksToNow(used) {
  const weeks = points('2026-01-26', 29, 7, used);
  weeks[28].partial = { start: '2026-08-10', end: '2026-08-15' };
  return weeks;
}

/** Costs are sums of floating point numbers, whose last digits depend on the order of adding. */
function rounded(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : Math.round(value * 1e6) / 1e6;
  if (Array.isArray(value)) return value.map(rounded);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, rounded(v)]));
}

// --- The tests ---

describe('session routes over two machines', () => {
  let root, server, port, files, stderr = '';

  before(async () => {
    ({ root, port } = await scratchServer());
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
      port,
      claudeDir: path.join(root, '.claude'),
      timeSaved: { multiplier: MULTIPLIER },
      terminal: 'none', // unsupported, so that no restore can open a terminal
      pricing: Object.fromEntries(Object.entries(RATE).map(([model, rate]) => [model,
        { input: rate * 1e6, output: rate * 1e6, cacheRead: rate * 1e6, cacheWrite: rate * 1e6 }]))
    }));
    fs.appendFileSync(path.join(root, 'no-network.js'), `Date.now = () => ${ms(NOW)};\n`);

    fs.mkdirSync(path.join(root, '.config', 'agent-downlink'), { recursive: true });
    fs.writeFileSync(path.join(root, '.config', 'agent-downlink', 'config.toml'),
      `mirror = ${JSON.stringify(path.join(root, 'mirror'))}\nmachine = "desk"\n`);
    fs.mkdirSync(path.join(root, 'work', 'app', '.beads'), { recursive: true });
    fs.mkdirSync(path.join(root, 'work', 'tool'));

    files = writeTree(root);
    writeHistory(root, 'desk', [
      { sessionId: 's-main', display: MAIN.summary, timestamp: MAIN.first, project: '/home/tester/work/app' },
      { sessionId: 'history-only', display: 'walrus notes', timestamp: HISTORY_ONLY_AT, project: '/home/tester/work/app' }
    ]);
    writeHistory(root, 'laptop', [
      { sessionId: 's-first', display: FIRST.summary, timestamp: FIRST.first, project: '/home/tester/work/app' },
      { sessionId: 'history-only', display: 'ibex on the laptop', timestamp: ms(NOW), project: '/home/tester/elsewhere' }
    ]);
    fs.writeFileSync(path.join(root, 'session-state.json'), JSON.stringify({
      sessions: Object.fromEntries(Object.entries(STATE).map(([id, entry]) => [id, { ...entry, updatedAt: UPDATED_AT }]))
    }));

    // One running process and one that is gone
    const active = path.join(root, '.claude', 'sessions');
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'running.json'), JSON.stringify({ pid: process.pid, sessionId: 's-main' }));
    fs.writeFileSync(path.join(active, 'ended.json'), JSON.stringify({ pid: 2_147_483_646, sessionId: 's-late' }));

    server = await startServer(root, { stderr: 'pipe' });
    server.stderr.on('data', (chunk) => { stderr += chunk; });
    await getJson(port, '/api/projects'); // reads the sessions
  });

  after(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(stderr, '');
  });

  /** The body of a request that has to succeed. */
  const okBody = async (urlPath) => {
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`);
    assert.equal(response.status, 200, urlPath);
    return response.json();
  };

  const assertBody = async (urlPath, expected) => {
    assert.deepStrictEqual(rounded(await okBody(urlPath)), rounded(expected), urlPath);
  };

  const project = (sessions) => {
    const { projectKey, projectName } = sessions[0];
    const dir = projectKey.startsWith('work/') ? path.join(root, projectKey) : null;
    return {
      key: projectKey, name: projectName, sessionCount: sessions.length, aggregate: aggregate(sessions),
      localPath: dir, hasBeads: projectName === 'app'
    };
  };

  it('/api/projects lists each project across machines, busiest first', async () => {
    await assertBody('/api/projects', [project(APP), project(TOOL), project([COWORK])]);
  });

  it('/api/projects lists one machine\'s share of each project', async () => {
    await assertBody('/api/projects?machine=desk', [project([MAIN, SHARED, RESUMED]), project([COWORK])]);
    await assertBody('/api/projects?machine=laptop', [project(TOOL), project([FIRST, LATE])]);
  });

  it('/api/sessions lists every session, newest first', async () => {
    await assertBody('/api/sessions', page(T3, LATE, COWORK, SHARED, RESUMED, FIRST, MAIN, T2, T1));
  });

  it('/api/sessions scopes by project, machine, range and time zone', async () => {
    await assertBody('/api/sessions?project=work%2Fapp', page(LATE, SHARED, RESUMED, FIRST, MAIN));
    await assertBody('/api/sessions?machine=desk', page(COWORK, SHARED, RESUMED, MAIN));
    await assertBody('/api/sessions?machine=laptop&project=work%2Fapp', page(LATE, FIRST));
    await assertBody(`/api/sessions?${JUNE}`, page(COWORK));
    await assertBody(`/api/sessions?${JUNE}&${LA}`, page(LATE, COWORK));
  });

  it('/api/sessions returns the WIP sessions that have a transcript', async () => {
    await assertBody('/api/sessions?status=wip', page(LATE, MAIN));
  });

  it('/api/sessions searches history text, and lists sessions that only history holds', async () => {
    await assertBody('/api/sessions?q=session+table', page(FIRST));
    const historyOnly = { total: 1, rows: [HISTORY_ONLY_ROW] };
    await assertBody('/api/sessions?q=walrus', historyOnly);
    // Found by the other machine's text, shown with the first machine's
    await assertBody('/api/sessions?q=ibex', historyOnly);
    await assertBody('/api/sessions?q=walrus&from=2026-03-01&to=2026-03-01', historyOnly);
    await assertBody('/api/sessions?q=walrus&project=work%2Fapp', { total: 0, rows: [] });
    await assertBody('/api/sessions?q=walrus&machine=desk', { total: 0, rows: [] });
  });

  it('/api/sessions searches session names and ids', async () => {
    await assertBody('/api/sessions?q=index+WORK', page(MAIN));
    await assertBody('/api/sessions?q=S-RESUM', page(RESUMED));
  });

  it('/api/sessions sorts by any column, and by id where that is level', async () => {
    await assertBody('/api/sessions?sort=turnCount', page(MAIN, SHARED, COWORK, FIRST, LATE, RESUMED, T1, T2, T3));
    await assertBody('/api/sessions?sort=turnCount&dir=asc', page(COWORK, FIRST, LATE, RESUMED, T1, T2, T3, SHARED, MAIN));
    await assertBody('/api/sessions?sort=projectName&dir=asc', page(COWORK, FIRST, LATE, MAIN, RESUMED, SHARED, T1, T2, T3));
  });

  it('/api/sessions/:id gives each session in full, counting each message once', async () => {
    for (const s of ALL) {
      const { filePath, fileSize, ...body } = await okBody(`/api/sessions/${s.sessionId}`);
      assert.deepStrictEqual(rounded(body), rounded(detail(s)), s.sessionId);
      assert.equal(filePath, files[s.sessionId]);
      assert.equal(fileSize, fs.statSync(files[s.sessionId]).size);
    }
  });

  it('/api/sessions/:id answers 404 for an id without a transcript', async () => {
    for (const id of ['history-only', 'nope', '__proto__']) {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${id}`);
      assert.equal(response.status, 404, id);
      assert.deepStrictEqual(await response.json(), { error: 'Session not found' });
    }
  });

  const machine = (name, sessions) => ({ machine: name, sessionCount: sessions.length, aggregate: aggregate(sessions) });

  it('/api/machines totals each machine within project, range and time zone', async () => {
    const everything = [machine('desk', DESK), machine('laptop', LAPTOP)];
    await assertBody('/api/machines', everything);
    await assertBody('/api/machines?machine=desk', everything);
    await assertBody('/api/machines?project=work%2Fapp',
      [machine('desk', [MAIN, SHARED, RESUMED]), machine('laptop', [FIRST, LATE])]);
    await assertBody(`/api/machines?${JUNE}`, [machine('desk', [COWORK])]);
    await assertBody(`/api/machines?${JUNE}&${LA}`, [machine('desk', [COWORK]), machine('laptop', [LATE])]);
  });

  it('/api/duplicates names the shadowed machine, whatever the scope', async () => {
    const report = [{ machine: 'laptop', shadowedBy: 'desk', sessionCount: 1 }];
    await assertBody('/api/duplicates', report);
    await assertBody(`/api/duplicates?project=work%2Ftool&machine=desk&${JUNE}`, report);
  });

  const stats = (sessions) => ({
    ...aggregate(sessions),
    activeSessions: [{ pid: process.pid, sessionId: 's-main' }],
    localMachine: 'desk',
    projectCount: new Set(sessions.map((s) => s.projectKey)).size,
    multiplier: MULTIPLIER
  });

  it('/api/stats totals the sessions in scope', async () => {
    await assertBody('/api/stats', stats(ALL));
    await assertBody('/api/stats?project=work%2Fapp', stats(APP));
    await assertBody('/api/stats?machine=laptop', stats(LAPTOP));
    await assertBody(`/api/stats?${JUNE}`, stats([COWORK]));
    await assertBody(`/api/stats?${JUNE}&${LA}`, stats([COWORK, LATE]));
    await assertBody('/api/stats?project=nowhere', stats([]));
  });

  it('/api/usage-stats gives weeks up to today when no range is set', async () => {
    const whole = {
      unit: 'week',
      points: weeksToNow({
        '2026-01-26': [T1], '2026-02-09': [T2], '2026-03-09': [MAIN], '2026-03-30': [FIRST, RESUMED],
        '2026-05-04': [SHARED], '2026-06-15': [COWORK], '2026-06-29': [LATE], '2026-07-27': [T3]
      })
    };
    const throughCowork = [
      day('2026-01-31', T1), day('2026-02-10', T2), day('2026-03-10', MAIN), day('2026-04-01', FIRST, RESUMED),
      day('2026-05-05', SHARED), day('2026-06-15', COWORK)
    ];
    await assertBody('/api/usage-stats', { ...whole, days: [...throughCowork, day('2026-07-01', LATE), day('2026-08-01', T3)] });
    await assertBody(`/api/usage-stats?${LA}`,
      { ...whole, days: [...throughCowork, day('2026-06-30', LATE), day('2026-07-31', T3)] });
    await assertBody('/api/usage-stats?project=work%2Ftool', {
      unit: 'week',
      points: weeksToNow({ '2026-01-26': [T1], '2026-02-09': [T2], '2026-07-27': [T3] }),
      days: [day('2026-01-31', T1), day('2026-02-10', T2), day('2026-08-01', T3)]
    });
  });

  it('/api/usage-stats gives days for a short range, dated in the time zone', async () => {
    await assertBody(`/api/usage-stats?${JUNE}`, {
      unit: 'day',
      points: points('2026-06-01', 30, 1, { '2026-06-15': [COWORK] }),
      days: [day('2026-06-15', COWORK)]
    });
    await assertBody(`/api/usage-stats?${JUNE}&${LA}`, {
      unit: 'day',
      points: points('2026-06-01', 30, 1, { '2026-06-15': [COWORK], '2026-06-30': [LATE] }),
      days: [day('2026-06-15', COWORK), day('2026-06-30', LATE)]
    });
    await assertBody('/api/usage-stats?machine=desk&from=2026-04-01&to=2026-04-02', {
      unit: 'day',
      points: points('2026-04-01', 2, 1, { '2026-04-01': [RESUMED] }),
      days: [day('2026-04-01', RESUMED)]
    });
  });

  it('/api/usage-stats gives months for a range of over a year', async () => {
    const months = [
      point('2025-08-01', '2025-08-31', [], { start: '2025-08-10', end: '2025-08-31' }),
      point('2025-09-01', '2025-09-30'), point('2025-10-01', '2025-10-31'), point('2025-11-01', '2025-11-30'),
      point('2025-12-01', '2025-12-31'), point('2026-01-01', '2026-01-31'), point('2026-02-01', '2026-02-28'),
      point('2026-03-01', '2026-03-31'), point('2026-04-01', '2026-04-30', [FIRST]),
      point('2026-05-01', '2026-05-31'), point('2026-06-01', '2026-06-30'),
      point('2026-07-01', '2026-07-31', [LATE]),
      point('2026-08-01', '2026-08-31', [], { start: '2026-08-01', end: '2026-08-15' })
    ];
    await assertBody('/api/usage-stats?machine=laptop&project=work%2Fapp&from=2025-08-10&to=2026-12-31', {
      unit: 'month', points: months, days: [day('2026-04-01', FIRST), day('2026-07-01', LATE)]
    });
  });

  it('/api/monthly-stats totals by month within scope and time zone', async () => {
    const throughMay = [
      month('2026-03', MAIN), month('2026-04', FIRST, RESUMED), month('2026-05', SHARED)
    ];
    await assertBody('/api/monthly-stats', [
      month('2026-01', T1), month('2026-02', T2), ...throughMay,
      month('2026-06', COWORK), month('2026-07', LATE), month('2026-08', T3)
    ]);
    await assertBody(`/api/monthly-stats?${LA}`, [
      month('2026-01', T1), month('2026-02', T2), ...throughMay, month('2026-06', COWORK, LATE), month('2026-07', T3)
    ]);
    await assertBody('/api/monthly-stats?project=work%2Fapp', [...throughMay, month('2026-07', LATE)]);
    await assertBody('/api/monthly-stats?machine=desk',
      [month('2026-03', MAIN), month('2026-04', RESUMED), month('2026-05', SHARED), month('2026-06', COWORK)]);
    await assertBody(`/api/monthly-stats?${JUNE}&${LA}`, [month('2026-06', COWORK, LATE)]);
  });

  it('/api/wip places every WIP mark, null where there is no transcript', async () => {
    const mark = (id, projectKey, onMachine) => ({ ...STATE[id], updatedAt: UPDATED_AT, projectKey, machine: onMachine });
    await assertBody('/api/wip', {
      's-main': mark('s-main', 'work/app', 'desk'),
      's-late': mark('s-late', 'work/app', 'laptop'),
      'history-only': mark('history-only', null, null),
      'no-such-session': mark('no-such-session', null, null)
    });
  });

  it('/api/restore/:id refuses a Cowork session', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/restore/s-cowork`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: root })
    });
    assert.equal(response.status, 400);
    assert.deepStrictEqual(await response.json(), { error: 'Cowork sessions cannot be resumed from the dashboard' });
  });
});
