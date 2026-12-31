const { describe, it, before, after, beforeEach } = require('node:test');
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
