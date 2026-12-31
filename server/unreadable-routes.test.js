const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getJson, scratchServer, startServer, stopServer } = require('./test-server');
const { user, reply, write } = require('./transcript-tree');

describe('a server without permission to read', () => {
  let root, server, port, stderr;

  const mirror = (...parts) => path.join(root, 'mirror', ...parts);
  const ids = async () => (await getJson(port, '/api/sessions')).rows.map((row) => row.sessionId).sort();

  before(async () => {
    ({ root, port } = await scratchServer());
    fs.mkdirSync(path.join(root, '.config', 'agent-downlink'), { recursive: true });
    fs.writeFileSync(path.join(root, '.config', 'agent-downlink', 'config.toml'),
      `mirror = ${JSON.stringify(mirror())}\nmachine = "desk"\n`);
    for (const machine of ['desk', 'laptop']) {
      write(mirror(machine, 'claude-code', 'projects', '-work', `${machine}.jsonl`),
        [user(machine, 0), reply(`m-${machine}`, 1, { model: 'claude-opus-5' })]);
    }
    write(mirror('laptop', 'claude-code', 'history.jsonl'), [{ sessionId: 'laptop', display: 'typed on the laptop' }]);
    // A copy of what the mirror holds, which must not be counted beside it
    write(path.join(root, '.claude', 'projects', '-work', 'local.jsonl'), [user('local', 0), reply('m-local', 1)]);
    server = await startServer(root, { stderr: 'pipe' });
    server.stderr.on('data', (chunk) => { stderr += chunk; });
  });

  beforeEach(async () => {
    await getJson(port, '/api/projects');
    assert.deepEqual(await getJson(port, '/api/unreadable'), []);
    stderr = '';
  });

  after(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const PLACES = {
    'the folder of a machine': () => mirror('laptop'),
    'a history.jsonl': () => mirror('laptop', 'claude-code', 'history.jsonl'),
    'the mirror': () => mirror(),
    'the config that names the mirror': () => path.join(root, '.config', 'agent-downlink', 'config.toml')
  };

  for (const [how, mode] of [['listed', 0o300], ['entered', 0o600]]) {
    it(`has no active sessions, and names their folder, while it may not be ${how}`, async () => {
      const folder = path.join(root, '.claude', 'sessions');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'running.json'), JSON.stringify({ pid: process.pid, cwd: '/work' }));
      assert.equal((await getJson(port, '/api/active')).length, 1);
      fs.chmodSync(folder, mode);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/active`);
        assert.deepEqual([response.status, await response.json()], [200, []]);
        assert.deepEqual((await getJson(port, '/api/stats')).activeSessions, []);
        await getJson(port, '/api/projects');
        assert.deepEqual(await getJson(port, '/api/unreadable'), [folder]);
        // Once for the refresh, and not for each request
        assert.equal(stderr.match(/Error reading/g).length, 1);
      } finally {
        fs.chmodSync(folder, 0o700);
        fs.rmSync(folder, { recursive: true });
      }
    });
  }

  for (const [place, find] of Object.entries(PLACES)) {
    it(`keeps every session and names ${place}, until it can be read`, async () => {
      const locked = find();
      const { mode } = fs.statSync(locked);
      fs.chmodSync(locked, 0);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/projects`);
        assert.equal(response.status, 200);
        assert.deepEqual(await getJson(port, '/api/unreadable'), [locked]);
        assert.deepEqual(await ids(), ['desk', 'laptop']);
        assert.equal((await getJson(port, '/api/sessions?q=typed+on+the+laptop')).total, 1);
        assert.match(stderr, /^Error reading .*: EACCES.*\n$/);
        assert.ok(stderr.startsWith(`Error reading ${locked}: `), stderr);
      } finally {
        fs.chmodSync(locked, mode);
      }

      await getJson(port, '/api/projects');
      assert.deepEqual(await getJson(port, '/api/unreadable'), []);
      assert.deepEqual(await ids(), ['desk', 'laptop']);
    });
  }
});

describe('a server started without permission to read the mirror config', () => {
  let root, port, server, stderr, configPath;

  beforeEach(async () => {
    ({ root, port } = await scratchServer());
    configPath = path.join(root, '.config', 'agent-downlink', 'config.toml');
    stderr = '';
  });

  afterEach(async () => {
    await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function start() {
    server = await startServer(root, { stderr: 'pipe' });
    server.stderr.on('data', (chunk) => { stderr += chunk; });
  }

  const ids = async () => (await getJson(port, '/api/sessions')).rows.map((row) => row.sessionId).sort();

  function writeConfig(mode) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `mirror = ${JSON.stringify(path.join(root, 'mirror'))}\nmachine = "desk"\n`, { mode });
  }

  const addLocal = (id) =>
    write(path.join(root, '.claude', 'projects', '-work', `${id}.jsonl`), [user(id, 0), reply(`m-${id}`, 1, { model: 'claude-opus-5' })]);

  it('reads ~/.claude into an empty index, and goes on reading it', async () => {
    writeConfig(0);
    addLocal('first');
    await start();
    assert.deepEqual(await ids(), ['first']);

    addLocal('second');
    await getJson(port, '/api/projects');
    assert.deepEqual(await ids(), ['first', 'second']);
    assert.deepEqual(await getJson(port, '/api/unreadable'), [configPath]);
  });

  it('keeps the sessions of the mirror and the name of this machine, and logs one line', { timeout: 20_000 }, async () => {
    writeConfig(0o600);
    for (const machine of ['desk', 'laptop']) {
      write(path.join(root, 'mirror', machine, 'claude-code', 'projects', '-work', 'both.jsonl'),
        [user('both', 0), reply('m-both', 1, { model: 'claude-opus-5' })]);
    }
    addLocal('local');
    await start();
    assert.deepEqual(await ids(), ['both']);
    // By the newest session, the other machine would come first
    write(path.join(root, 'mirror', 'laptop', 'claude-code', 'projects', '-work', 'newer.jsonl'),
      [user('newer', 50), reply('m-newer', 51, { model: 'claude-opus-5' })]);
    await getJson(port, '/api/projects');
    await stopServer(server);
    fs.chmodSync(configPath, 0);
    stderr = '';

    await start();
    // Only the refresh at the start runs, and names the path when it has ended
    while ((await getJson(port, '/api/unreadable')).length === 0) await new Promise((resolve) => { setTimeout(resolve, 5); });
    assert.deepEqual(await ids(), ['both', 'newer']);
    assert.equal((await getJson(port, '/api/stats')).localMachine, 'desk');
    const { machine } = await getJson(port, '/api/sessions/both');
    assert.equal(machine, 'desk');
    assert.match(stderr, /^Error reading .*config\.toml: EACCES.*\n$/);
  });
});
