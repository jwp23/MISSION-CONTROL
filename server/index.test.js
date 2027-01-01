const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { NO_PRICES, getJson, scratchServer, startServer, stopServer } = require('./test-server');

function accepts(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 });
    const settle = (result) => { socket.destroy(); resolve(result); };
    socket.on('connect', () => settle(true));
    socket.on('error', () => settle(false));
    socket.on('timeout', () => settle(false));
  });
}

/** One session of 10 tokens on `model`, started on `date` at `time` UTC. */
function writeSession(claudeDir, date, { time = '12:00:00', model = 'claude-opus-5' } = {}) {
  const dir = path.join(claudeDir, 'projects', '-tmp-usage');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${date}.jsonl`), JSON.stringify({
    type: 'assistant', sessionId: date, timestamp: `${date}T${time}Z`, requestId: `req-${date}`,
    message: {
      id: `msg-${date}`, model, content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: 4, output_tokens: 6 }
    }
  }));
}

async function putJson(port, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return response.json();
}

async function statusFor(hostHeader, port, urlPath) {
  const request = http.get({ host: '127.0.0.1', port, path: urlPath, headers: { host: hostHeader } });
  const [response] = await once(request, 'response');
  response.resume();
  return response.statusCode;
}

describe('dashboard server', () => {
  let root, server, port;

  before(async () => {
    ({ root, port } = await scratchServer());

    for (const date of ['2026-01-05', '2026-01-06', '2026-07-01']) writeSession(path.join(root, '.claude'), date);
    writeSession(path.join(root, '.claude'), '2026-08-01', { time: '02:00:00' }); // July 31 in the Americas
    fs.writeFileSync(path.join(root, '.claude', 'history.jsonl'), [
      { sessionId: '2026-07-01', display: 'walrus migration', timestamp: Date.parse('2026-07-01T12:00:00Z'), project: '/tmp/usage' },
      { sessionId: 'history-only', display: 'walrus notes', timestamp: Date.parse('2026-03-01T12:00:00Z'), project: '/tmp/gone' }
    ].map((entry) => JSON.stringify(entry)).join('\n'));

    server = await startServer(root);
  });

  after(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Stays ahead of the tests that request /api/projects, which scans too
  it('has sessions without /api/projects being requested', async () => {
    const { rows } = await getJson(port, '/api/sessions');
    assert.deepEqual(rows.map((s) => s.sessionId).sort(), ['2026-01-05', '2026-01-06', '2026-07-01', '2026-08-01']);
  });

  it('names the local machine in the stats, null without a mirror', async () => {
    assert.equal((await getJson(port, '/api/stats')).localMachine, null);
  });

  it('has no machines or duplicates to list without a mirror', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    assert.deepEqual(await getJson(port, '/api/machines'), []);
    assert.deepEqual(await getJson(port, '/api/duplicates'), []);
  });

  it('accepts connections on 127.0.0.1', async () => {
    assert.equal(await accepts('127.0.0.1', port), true);
  });

  it('refuses connections on every other address', async () => {
    const external = Object.values(os.networkInterfaces()).flat()
      .filter((a) => !a.internal && a.family === 'IPv4')
      .map((a) => a.address);
    // ::1 answers only when the server is bound to the wildcard address
    for (const host of ['::1', ...external]) {
      assert.equal(await accepts(host, port), false, `accepted a connection on ${host}`);
    }
  });

  it('serves requests addressed to localhost or 127.0.0.1', async () => {
    for (const name of ['localhost', '127.0.0.1']) {
      assert.equal(await statusFor(`${name}:${port}`, port, '/api/config'), 200, name);
    }
  });

  // A rebound DNS name reaches loopback but still sends its own Host header
  it('rejects requests addressed to any other host name', async () => {
    for (const urlPath of ['/api/config', '/']) {
      assert.equal(await statusFor(`rebound.example:${port}`, port, urlPath), 403, urlPath);
    }
  });

  it('groups usage by the length of the window and sends the daily usage with it', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    const summary = ({ unit, points }) => [unit, points.filter((p) => p.tokens).map((p) => [p.start, p.end, p.tokens, p.models])];
    const opus = (n) => ({ 'claude-opus-5': n });

    assert.deepEqual(summary(await getJson(port, '/api/usage-stats')), ['week', [
      ['2026-01-05', '2026-01-11', 20, opus(20)],
      ['2026-06-29', '2026-07-05', 10, opus(10)],
      ['2026-07-27', '2026-08-02', 10, opus(10)],
    ]]);
    assert.deepEqual(summary(await getJson(port, '/api/usage-stats?from=2026-01-05&to=2026-01-11')), ['day', [
      ['2026-01-05', '2026-01-05', 10, opus(10)],
      ['2026-01-06', '2026-01-06', 10, opus(10)],
    ]]);
    const { days } = await getJson(port, '/api/usage-stats');
    assert.deepEqual(days.map((d) => [d.date, d.tokens]), [['2026-01-05', 10], ['2026-01-06', 10], ['2026-07-01', 10], ['2026-08-01', 10]]);
  });

  it('lists a session with its edited summary through every status change', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    const listed = async () => {
      const row = (await getJson(port, '/api/sessions')).rows.find((s) => s.sessionId === '2026-01-05');
      return [row.summary, row.status, row.statusNote];
    };

    await putJson(port, '/api/sessions/2026-01-05/summary', { summary: 'Edited' });
    assert.deepEqual(await listed(), ['Edited', null, null]);
    await putJson(port, '/api/sessions/2026-01-05/status', { status: 'wip', note: 'n' });
    assert.deepEqual(await listed(), ['Edited', 'wip', 'n']);
    await putJson(port, '/api/sessions/2026-01-05/status', { status: null });
    assert.deepEqual(await listed(), ['Edited', null, null]);
  });

  it('dates usage, months and ranges in the time zone the browser sends', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    const tz = 'tz=America%2FLos_Angeles';

    const { days } = await getJson(port, `/api/usage-stats?${tz}`);
    assert.equal(days.at(-1).date, '2026-07-31');
    const months = await getJson(port, `/api/monthly-stats?${tz}`);
    assert.deepEqual(months.map((m) => [m.month, m.sessions]), [['2026-01', 2], ['2026-07', 2]]);
    const july = `from=2026-07-31&to=2026-07-31&${tz}`;
    assert.deepEqual((await getJson(port, `/api/sessions?${july}`)).rows.map((s) => s.sessionId), ['2026-08-01']);
    assert.equal((await getJson(port, `/api/stats?${july}`)).sessionCount, 1);
    assert.deepEqual((await getJson(port, `/api/usage-stats?${july}`)).days.map((d) => d.date), ['2026-07-31']);
  });

  const pageOf = async (query) => {
    const { total, rows } = await getJson(port, `/api/sessions?${query}`);
    return [total, rows.map((r) => r.sessionId)];
  };

  it('pages sessions, newest first', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    assert.deepEqual(await pageOf('limit=3'), [4, ['2026-08-01', '2026-07-01', '2026-01-06']]);
    assert.deepEqual(await pageOf('limit=3&offset=3'), [4, ['2026-01-05']]);
    assert.deepEqual(await pageOf('dir=asc&limit=1'), [4, ['2026-01-05']]);
    assert.deepEqual(await pageOf('from=2026-01-01&to=2026-01-31'), [2, ['2026-01-06', '2026-01-05']]);
  });

  it('no longer serves the unpaged session lists', async () => {
    for (const urlPath of ['/api/sessions/all', '/api/search?q=walrus']) {
      assert.equal(await statusFor(`127.0.0.1:${port}`, port, urlPath), 404, urlPath);
    }
  });

  it('answers a bad parameter with 400 and names it', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions?sort=nope`);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /sort/);
  });

  it('matches q on the edited summary and on the history text behind it', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    await putJson(port, '/api/sessions/2026-07-01/summary', { summary: 'Retitled narwhal' });

    const { rows } = await getJson(port, '/api/sessions?q=NARWHAL');
    assert.deepEqual(rows.map((r) => [r.sessionId, r.summary]), [['2026-07-01', 'Retitled narwhal']]);
    assert.deepEqual(await pageOf('q=walrus+migration'), [1, ['2026-07-01']]);
  });

  it('includes history-only sessions for q, but not under a project, machine or status filter', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    assert.deepEqual(await pageOf('q=walrus'), [2, ['2026-07-01', 'history-only']]);
    assert.deepEqual((await getJson(port, '/api/sessions?q=walrus+notes')).rows, [{
      sessionId: 'history-only', summary: 'walrus notes', project: '/tmp/gone',
      firstTimestamp: Date.parse('2026-03-01T12:00:00Z'), status: null, statusNote: null
    }]);
    assert.deepEqual(await pageOf('q=walrus+notes&from=2026-03-01&to=2026-03-01'), [1, ['history-only']]);
    assert.deepEqual(await pageOf('q=walrus+notes&from=2026-04-01'), [0, []]);
    assert.deepEqual(await pageOf('q=walrus&project=(temp)'), [1, ['2026-07-01']]);
    assert.deepEqual(await pageOf('q=walrus&machine=elsewhere'), [0, []]);
    assert.deepEqual(await pageOf('q=walrus&status=wip'), [0, []]);
    assert.equal((await pageOf(''))[0], 4);
  });

  it('shows and matches the edited summary of a history-only session', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    await putJson(port, '/api/sessions/history-only/summary', { summary: 'Kept ibex' });
    const { rows } = await getJson(port, '/api/sessions?q=ibex');
    assert.deepEqual(rows.map((r) => [r.sessionId, r.summary]), [['history-only', 'Kept ibex']]);
    await putJson(port, '/api/sessions/history-only/summary', { summary: 'walrus notes' });
  });

  it('shows the status of a history-only session', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    await putJson(port, '/api/sessions/history-only/status', { status: 'wip', note: 'n' });
    const { rows } = await getJson(port, '/api/sessions?q=walrus+notes');
    assert.deepEqual(rows.map((r) => [r.sessionId, r.status, r.statusNote]), [['history-only', 'wip', 'n']]);
    await putJson(port, '/api/sessions/history-only/status', { status: null });
  });

  it('says where each WIP session lives, null when the session is unknown', async () => {
    await getJson(port, '/api/projects'); // reads the sessions
    await putJson(port, '/api/sessions/2026-01-06/status', { status: 'wip', note: 'n' });
    await putJson(port, '/api/sessions/no-such-session/status', { status: 'wip' });

    const wip = await getJson(port, '/api/wip');
    const where = (id) => [wip[id].note, wip[id].projectKey, wip[id].machine];
    assert.deepEqual(where('2026-01-06'), ['n', '(temp)', null]);
    assert.deepEqual(where('no-such-session'), ['', null, null]);
    assert.deepEqual(await pageOf('status=wip'), [1, ['2026-01-06']]);

    for (const id of ['2026-01-06', 'no-such-session']) {
      await putJson(port, `/api/sessions/${id}/status`, { status: null });
    }
  });
});

describe('during the scan at server start', () => {
  let root, server, port, historyPath;

  // The scan reads history.jsonl first, and a pipe keeps it waiting until something is written
  before(async () => {
    ({ root, port } = await scratchServer());
    writeSession(path.join(root, '.claude'), '2026-01-05');
    fs.writeFileSync(path.join(root, 'session-state.json'),
      JSON.stringify({ sessions: { '2026-01-05': { status: 'wip', note: '' } } }));
    historyPath = path.join(root, '.claude', 'history.jsonl');
    execFileSync('mkfifo', [historyPath]);
    server = await startServer(root);
  });

  after(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers for sessions and WIP marks once the scan has ended', async () => {
    let answered = 0;
    const answers = Promise.all(['/api/sessions', '/api/wip'].map(async (urlPath) => {
      const answer = await getJson(port, urlPath);
      answered++;
      return answer;
    }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(answered, 0, 'answered during the scan');

    fs.writeFileSync(historyPath, '\n', { flag: 'r+' }); // r+ does not wait for a reader
    const [page, wip] = await answers;
    assert.deepEqual([page.total, page.rows.map((r) => r.sessionId)], [1, ['2026-01-05']]);
    assert.equal(wip['2026-01-05'].projectKey, '(temp)');
  });
});

describe('while the prices are being fetched at server start', () => {
  let root, server, port, pricesPath, stderr;

  // The fetch reads a pipe, which keeps it waiting until something is written
  before(async () => {
    ({ root, port } = await scratchServer());
    writeSession(path.join(root, '.claude'), '2026-01-05', { model: 'claude-newcomer-1' });
    pricesPath = path.join(root, 'litellm-prices');
    execFileSync('mkfifo', [pricesPath]);
    fs.writeFileSync(path.join(root, 'no-network.js'), `global.fetch = async () => {
      const prices = await require('node:fs').promises.readFile(${JSON.stringify(pricesPath)}, 'utf8');
      return { ok: true, json: async () => JSON.parse(prices) };
    };\n`);
    server = await startServer(root, { stderr: 'pipe', expected: [] });
    stderr = '';
    server.stderr.on('data', (chunk) => { stderr += chunk; });
  });

  after(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('costs sessions at the fetched prices', async () => {
    const answer = getJson(port, '/api/sessions');
    await new Promise((resolve) => setTimeout(resolve, 200));
    fs.writeFileSync(pricesPath, JSON.stringify({
      'claude-newcomer-1': { litellm_provider: 'anthropic', input_cost_per_token: 1, output_cost_per_token: 2 }
    }), { flag: 'r+' }); // r+ does not wait for a reader

    const { rows } = await answer;
    assert.deepEqual(rows.map((r) => [r.sessionId, r.totalCost]), [['2026-01-05', 16]]);
    await stopServer(server);
    assert.equal(stderr, '');
  });
});

describe('a server with no price history and a corrupt seed', () => {
  let root, port, server, stderr;

  beforeEach(async () => {
    ({ root, port } = await scratchServer());
    writeSession(path.join(root, '.claude'), '2026-01-05', { model: 'claude-newcomer-1' });
    fs.writeFileSync(path.join(root, 'server', 'pricing-seed.json'), '{not valid json');
    stderr = '';
  });

  afterEach(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function start(expected) {
    server = await startServer(root, { stderr: 'pipe', expected });
    server.stderr.on('data', (chunk) => { stderr += chunk; });
  }

  // The project list waits for the refresh, and so for any recalculation
  const costs = async () => {
    await getJson(port, '/api/projects');
    return (await getJson(port, '/api/sessions')).rows.map((r) => r.totalCost);
  };
  const historyFile = () => path.join(root, 'pricing-history.json');

  it('runs without prices, then corrects the stored costs once they can be fetched', async () => {
    await start([NO_PRICES, /^pricing: no prices until a refresh succeeds, seed unreadable/m]);
    assert.deepEqual(await costs(), [0]);
    assert.equal(fs.existsSync(historyFile()), false);
    await stopServer(server);
    assert.match(stderr, /no rate for model "claude-newcomer-1"/);

    fs.writeFileSync(path.join(root, 'no-network.js'), `global.fetch = async () => ({ ok: true, json: async () => ({
      'claude-newcomer-1': { litellm_provider: 'anthropic', input_cost_per_token: 1, output_cost_per_token: 2 }
    }) });\n`);
    stderr = '';
    await start([/^pricing: history updated from LiteLLM$/m]);

    assert.deepEqual(await costs(), [16]);
    assert.ok(fs.existsSync(historyFile()));
    await stopServer(server);
    assert.equal(stderr, '');
  });
});

describe('the session index file', () => {
  let root, port, servers, stderr;

  beforeEach(async () => {
    ({ root, port } = await scratchServer());
    for (const date of ['2026-01-05', '2026-01-06']) writeSession(path.join(root, '.claude'), date);
    servers = [];
    stderr = '';
  });

  afterEach(async () => {
    for (const server of servers) await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function start(options) {
    const server = await startServer(root, { stderr: 'pipe', ...options });
    servers.push(server);
    server.stderr.on('data', (chunk) => { stderr += chunk; });
    return server;
  }

  const indexFile = () => path.join(root, 'session-index.db');
  const idsAt = async (serverPort) => (await getJson(serverPort, '/api/sessions')).rows.map((r) => r.sessionId);
  const statusOf = async (urlPath) => (await fetch(`http://127.0.0.1:${port}${urlPath}`)).status;

  it('can be deleted between runs without losing a WIP mark or an edited summary', async () => {
    const listed = async () => (await getJson(port, '/api/sessions')).rows
      .map((r) => [r.sessionId, r.summary, r.status, r.statusNote, r.totalTokens]);
    const first = await start();
    await putJson(port, '/api/sessions/2026-01-05/summary', { summary: 'Edited' });
    await putJson(port, '/api/sessions/2026-01-05/status', { status: 'wip', note: 'n' });
    const before = await listed();
    assert.deepEqual(before[1], ['2026-01-05', 'Edited', 'wip', 'n', 10]);
    await stopServer(first);

    // Only the file itself: SQLite's -wal and -shm files stay behind
    fs.rmSync(indexFile());
    await start();
    assert.deepEqual(await listed(), before);
    assert.deepEqual(Object.keys(await getJson(port, '/api/wip')), ['2026-01-05']);
    assert.ok(fs.existsSync(indexFile()));
    assert.equal(stderr, '');
  });

  it('holds each transcript under its own path when built under node --watch, as npm run dev does', async () => {
    const ids = Array.from({ length: 28 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`); // enough for worker threads
    for (const id of ids) writeSession(path.join(root, '.claude'), id);
    await start({ nodeArgs: ['--watch'] });

    const { sessionCount, totalInputTokens, totalOutputTokens } = await getJson(port, '/api/stats');
    assert.deepEqual([sessionCount, totalInputTokens, totalOutputTokens], [30, 120, 180]);
    for (const id of ids) {
      assert.equal(path.basename((await getJson(port, `/api/sessions/${id}`)).filePath), `${id}.jsonl`);
    }
    assert.equal(stderr, '');
  });

  it('serves two servers at once', async () => {
    await start();
    const { port: otherPort, root: otherRoot } = await scratchServer(); // for its free port
    fs.rmSync(otherRoot, { recursive: true, force: true });
    const configPath = path.join(root, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), port: otherPort }));
    await start();

    const ports = [port, otherPort];
    assert.deepEqual(await Promise.all(ports.map(idsAt)), Array(2).fill(['2026-01-06', '2026-01-05']));
    writeSession(path.join(root, '.claude'), '2026-01-07');
    const projects = await Promise.all(ports.map((p) => getJson(p, '/api/projects')));
    assert.deepEqual(projects.map(([project]) => project.sessionCount), [3, 3]);
    assert.deepEqual(await Promise.all(ports.map(idsAt)), Array(2).fill(['2026-01-07', '2026-01-06', '2026-01-05']));
    assert.ok(fs.existsSync(indexFile()));
    assert.equal(stderr, '');
  });

  it('answers from the last refresh while the next one runs, except for the project list', { timeout: 10_000 }, async () => {
    fs.mkdirSync(path.join(root, 'mirror', 'desk'), { recursive: true });
    fs.symlinkSync(path.join(root, '.claude'), path.join(root, 'mirror', 'desk', 'claude-code'));
    fs.mkdirSync(path.join(root, '.config', 'agent-downlink'), { recursive: true });
    fs.writeFileSync(path.join(root, '.config', 'agent-downlink', 'config.toml'),
      `mirror = ${JSON.stringify(path.join(root, 'mirror'))}\nmachine = "desk"\n`);
    const first = await start();
    await getJson(port, '/api/projects');
    await stopServer(first);

    // The refresh waits for the prices, which wait for this pipe until something is written
    const pricesPath = path.join(root, 'litellm-prices');
    execFileSync('mkfifo', [pricesPath]);
    fs.writeFileSync(path.join(root, 'no-network.js'),
      `global.fetch = () => require('node:fs').promises.readFile(${JSON.stringify(pricesPath)}).then(() => { throw new Error('no prices'); });\n`);
    writeSession(path.join(root, '.claude'), '2026-01-07');
    await start({ expected: [] });
    let refreshed = false;
    const projects = getJson(port, '/api/projects').then((answer) => { refreshed = true; return answer; });
    assert.deepEqual(await idsAt(port), ['2026-01-06', '2026-01-05']);
    const { sessionCount, localMachine } = await getJson(port, '/api/stats');
    assert.deepEqual([sessionCount, localMachine], [2, 'desk']);
    assert.equal((await getJson(port, '/api/beads')).machine, 'desk');
    assert.equal(refreshed, false);

    fs.writeFileSync(pricesPath, '\n', { flag: 'r+' }); // r+ does not wait for a reader
    assert.equal((await projects)[0].sessionCount, 3);
    assert.deepEqual(await idsAt(port), ['2026-01-07', '2026-01-06', '2026-01-05']);
  });

  it('gives an error rather than empty totals until a first build succeeds', async () => {
    const failing = path.join(root, '.claude', 'projects', '-tmp-failing');
    fs.mkdirSync(failing);
    fs.appendFileSync(path.join(root, 'no-network.js'), `
      const fs = require('node:fs');
      const { readdirSync } = fs;
      fs.readdirSync = (dir, ...rest) => {
        if (dir === ${JSON.stringify(failing)}) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return readdirSync(dir, ...rest);
      };
`);
    const server = await start();
    for (const urlPath of ['/api/stats', '/api/sessions', '/api/wip', '/api/beads', '/api/projects']) {
      assert.equal(await statusOf(urlPath), 500, urlPath);
    }

    fs.rmdirSync(failing);
    assert.equal(await statusOf('/api/projects'), 200);
    assert.deepEqual(await idsAt(port), ['2026-01-06', '2026-01-05']);
    await stopServer(server);
    // One line for the scan at start and one for that of /api/projects
    assert.match(stderr, /^(Failed to scan sessions: EIO: i\/o error\n){2}$/);
  });

  it('follows the multiplier at once, and prices from the next refresh', async () => {
    const dir = path.join(root, '.claude', 'projects', '-tmp-usage');
    fs.appendFileSync(path.join(dir, '2026-01-05.jsonl'),
      `\n${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1000 })}\n`);
    await start();
    const session = async () => {
      const { timeSaved, totalCost } = (await getJson(port, '/api/sessions')).rows[1];
      return [timeSaved.multiplier, timeSaved.timeSavedMs, totalCost];
    };
    const [multiplier, timeSavedMs, cost] = await session();
    assert.deepEqual([multiplier, timeSavedMs], [8, 7000]);

    const rate = { input: 1e6, output: 2e6, cacheRead: 0, cacheWrite: 0 };
    await putJson(port, '/api/config', { timeSaved: { multiplier: 3 }, pricing: { 'claude-opus-5': rate } });
    assert.deepEqual(await session(), [3, 2000, cost]);
    assert.equal((await getJson(port, '/api/stats')).timeSavedMs, 2000);
    await getJson(port, '/api/projects');
    assert.deepEqual(await session(), [3, 2000, 16]);
    assert.equal(stderr, '');
  });
});

describe('bead counts', () => {
  let root, server, port, stderr;

  /** A server with one project at work/demo, whose `bd` is the given shell script. */
  async function startWithBd(script) {
    ({ root, port } = await scratchServer());
    const dir = path.join(root, '.claude', 'projects', '-home-tester-work-demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'demo.jsonl'), JSON.stringify({
      type: 'user', sessionId: 'demo', cwd: '/home/tester/work/demo', timestamp: '2026-04-01T12:00:00Z',
      message: { role: 'user', content: 'count the beads' }
    }));
    fs.mkdirSync(path.join(root, 'work', 'demo', '.beads'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'bd'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

    server = await startServer(root, {
      env: { PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` },
      stderr: 'pipe'
    });
    stderr = '';
    server.stderr.on('data', (chunk) => { stderr += chunk; });
  }

  afterEach(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('counts the beads of a project and marks it in the project list', async () => {
    await startWithBd(`echo '{"created_at":"2026-04-01T00:00:00Z","closed_at":"2026-04-02T00:00:00Z"}'
echo '{"created_at":"2026-04-03T00:00:00Z"}'`);

    assert.deepEqual(await getJson(port, '/api/beads'),
      { hasBeads: true, created: 2, closed: 1, machine: null, failed: [] });
    const [project] = await getJson(port, '/api/projects');
    assert.equal(project.hasBeads, true);
    await stopServer(server);
    assert.equal(stderr, '');
  });

  it('names a project whose export failed', async () => {
    await startWithBd('exit 1');

    assert.deepEqual(await getJson(port, '/api/beads'),
      { hasBeads: true, created: 0, closed: 0, machine: null, failed: ['demo'] });
    await stopServer(server);
    assert.match(stderr, /^\[beads\] bd export failed for .*work\/demo: Command failed/);
  });
});
