/**
 * Statuses and bodies of the routes that the other route tests leave open: the
 * running sessions, plan usage, the configuration, the session writes, restore
 * and the failures. Every server runs from a scratch copy with HOME inside it.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scratchServer, startServer, stopServer } = require('./test-server');
const { user, reply, write } = require('./transcript-tree');

let root, port, server, stderr;

beforeEach(async () => {
  ({ root, port } = await scratchServer());
  server = undefined;
  stderr = '';
});

afterEach(async () => {
  await stopServer(server);
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(options) {
  server = await startServer(root, { stderr: 'pipe', ...options });
  server.stderr.on('data', (chunk) => { stderr += chunk; });
}

/** Stop the server, so that all it logged has arrived. */
async function loggedErrors() {
  await stopServer(server);
  return stderr;
}

/** The status and JSON body of one request; `body` is sent as JSON. */
async function request(method, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  return [response.status, await response.json()];
}

const inRoot = (...parts) => path.join(root, ...parts);
const readJson = (name) => JSON.parse(fs.readFileSync(inRoot(name), 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const configure = (updates) => writeJson(inRoot('config.json'), { ...readJson('config.json'), ...updates });

describe('GET /api/active', () => {
  it('gives the record of each process that is still running', async () => {
    const record = { pid: process.pid, sessionId: 'live', cwd: '/tmp/live' };
    writeJson(inRoot('.claude', 'sessions', 'running.json'), record);
    writeJson(inRoot('.claude', 'sessions', 'ended.json'), { pid: 2_147_483_646, sessionId: 'gone' });
    await start();

    assert.deepEqual(await request('GET', '/api/active'), [200, [record]]);
    assert.equal(await loggedErrors(), '');
  });
});

describe('GET /api/beads', () => {
  it('answers 200 with no counts when no project has beads', async () => {
    await start();

    assert.deepEqual(await request('GET', '/api/beads'),
      [200, { hasBeads: false, created: 0, closed: 0, machine: null, failed: [] }]);
    assert.equal(await loggedErrors(), '');
  });
});

describe('GET /api/plan-usage and GET /api/unreadable', () => {
  it('give null and no paths when there is nothing to report', async () => {
    await start();

    assert.deepEqual(await request('GET', '/api/plan-usage'), [200, null]);
    assert.deepEqual(await request('GET', '/api/unreadable'), [200, []]);
    assert.equal(await loggedErrors(), '');
  });

  it('gives the latest plan usage reading of Claude Desktop', async () => {
    writeJson(inRoot('Library', 'Application Support', 'Claude', 'plan-usage-history.json'),
      { samples: [{ t: 1000, u: { fh: 10, sd: 20 } }, { t: 2000, u: { fh: 30 } }] });
    await start();

    assert.deepEqual(await request('GET', '/api/plan-usage'), [200, { sampledAt: 2000, fiveHour: 30, sevenDay: null }]);
  });
});

describe('the configuration routes', () => {
  it('GET /api/config gives config.json with the home directory expanded', async () => {
    configure({ claudeDir: '~/.claude', terminal: 'kitty' });
    await start();

    assert.deepEqual(await request('GET', '/api/config'),
      [200, { port, claudeDir: inRoot('.claude'), terminal: 'kitty', timeSaved: { multiplier: 8 } }]);
  });

  it('PUT /api/config replaces the keys it is sent, answers with the whole and saves it', async () => {
    await start();
    const merged = { port, claudeDir: inRoot('.claude'), timeSaved: { preset: 'senior', multiplier: 1.3 }, terminal: 'kitty' };

    assert.deepEqual(await request('PUT', '/api/config', { timeSaved: merged.timeSaved, terminal: 'kitty' }),
      [200, merged]);
    assert.deepEqual(await request('GET', '/api/config'), [200, merged]);
    assert.deepEqual(readJson('config.json'), merged);
    assert.equal(await loggedErrors(), '');
  });

  it('PUT /api/config keeps the timeSaved it is not sent', async () => {
    await start();

    const [status, { timeSaved, terminal }] = await request('PUT', '/api/config', { terminal: 'kitty' });
    assert.deepEqual([status, timeSaved, terminal], [200, { multiplier: 8 }, 'kitty']);
  });

  it('PUT /api/config answers 400 and changes nothing for a timeSaved without a usable multiplier', async () => {
    await start();
    const before = readJson('config.json');
    const refusal = { error: 'timeSaved.multiplier must be a number above 0' };

    for (const timeSaved of ['null', '8', '[]', '{}', '{"preset":"senior"}', '{"multiplier":null}', '{"multiplier":"8"}',
      '{"multiplier":0}', '{"multiplier":-1}', '{"multiplier":1e999}']) {
      // Sent as text, since JSON.stringify cannot write a number too large for JavaScript
      const response = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: `{"timeSaved":${timeSaved},"terminal":"kitty"}`
      });
      assert.deepEqual([response.status, await response.json()], [400, refusal], timeSaved);
    }
    assert.deepEqual(await request('GET', '/api/config'), [200, before]);
    assert.deepEqual(readJson('config.json'), before);
    const [status, { multiplier }] = await request('GET', '/api/stats');
    assert.deepEqual([status, multiplier], [200, 8]);
    assert.equal(await loggedErrors(), '');
  });

  it('PUT /api/config answers 500 and changes nothing when the file cannot be written', async () => {
    await start();
    const [, before] = await request('GET', '/api/config');
    fs.rmSync(inRoot('config.json'));
    fs.mkdirSync(inRoot('config.json'));

    const [status, body] = await request('PUT', '/api/config', { terminal: 'kitty' });
    assert.equal(status, 500);
    assert.match(body.error, /^EISDIR/);
    assert.deepEqual(await request('GET', '/api/config'), [200, before]);
  });
});

describe('the session write routes', () => {
  const STATUS = '/api/sessions/abc/status';
  const SUMMARY = '/api/sessions/abc/summary';
  const saved = () => readJson('session-state.json').sessions;

  it('answer with the session id and what is now saved of it', async () => {
    await start();
    const answer = async (urlPath, body) => {
      const [status, { updatedAt, ...rest }] = await request('PUT', urlPath, body);
      assert.equal(status, 200);
      assert.equal(updatedAt, saved().abc?.updatedAt);
      return rest;
    };

    assert.deepEqual(await answer(STATUS, { status: 'complete' }), { sessionId: 'abc', status: 'complete', note: '' });
    assert.deepEqual(await answer(STATUS, { status: 'wip', note: 'n' }), { sessionId: 'abc', status: 'wip', note: 'n' });
    assert.deepEqual(await answer(SUMMARY, { summary: 'Edited' }),
      { sessionId: 'abc', status: 'wip', note: 'n', summary: 'Edited' });
    assert.deepEqual(await answer(STATUS, { status: null }), { sessionId: 'abc', summary: 'Edited' });
    assert.equal(await loggedErrors(), '');
  });

  it('answer with the session id alone once nothing is saved of it', async () => {
    await start();
    await request('PUT', STATUS, { status: 'wip' });

    assert.deepEqual(await request('PUT', STATUS, { status: null }), [200, { sessionId: 'abc' }]);
    assert.deepEqual(saved(), {});
  });

  it('answer 400 and save nothing for a value they do not take', async () => {
    await start();
    const badStatus = { error: 'Status must be "wip", "complete", or null' };
    const badSummary = { error: 'summary must be a string' };

    for (const body of [{ status: 'done' }, { status: '' }, { status: false }, { note: 'n' }, {}, undefined]) {
      assert.deepEqual(await request('PUT', STATUS, body), [400, badStatus], JSON.stringify(body));
    }
    for (const body of [{}, { summary: 7 }, { summary: null }, undefined]) {
      assert.deepEqual(await request('PUT', SUMMARY, body), [400, badSummary], JSON.stringify(body));
    }
    assert.equal(fs.existsSync(inRoot('session-state.json')), false);
    assert.equal(await loggedErrors(), '');
  });

  it('keep the WIP mark when the status is missing', async () => {
    await start();
    await request('PUT', STATUS, { status: 'wip', note: 'n' });
    const before = saved();

    for (const body of [undefined, {}]) {
      assert.equal((await request('PUT', STATUS, body))[0], 400, JSON.stringify(body));
    }
    assert.deepEqual(saved(), before);
    assert.equal(before.abc.status, 'wip');
  });

  it('answer 400 to a body that is not JSON', async () => {
    // Express logs no errors under NODE_ENV=test, which the tests may be run with
    await start({ env: { NODE_ENV: 'development' } });
    for (const urlPath of [STATUS, SUMMARY]) {
      const response = await fetch(`http://127.0.0.1:${port}${urlPath}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
      assert.equal(response.status, 400, urlPath);
      await response.text();
    }
    assert.equal(fs.existsSync(inRoot('session-state.json')), false);
    // Express logs the error of each after answering it, so the lines can still be on their way
    const logged = () => stderr.match(/^SyntaxError: /gm)?.length ?? 0;
    for (const deadline = Date.now() + 5000; logged() < 2 && Date.now() < deadline;) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    await loggedErrors();
    assert.equal(logged(), 2);
  });

  it('answer 500 and change nothing when the state cannot be written', async () => {
    await start();
    await request('PUT', '/api/sessions/kept/status', { status: 'wip' });
    const [, marks] = await request('GET', '/api/wip');
    const before = saved();
    fs.mkdirSync(inRoot('session-state.json.tmp')); // where a save writes first

    for (const [urlPath, body] of [[STATUS, { status: 'wip' }], [SUMMARY, { summary: 'Edited' }],
      ['/api/sessions/kept/status', { status: null }], ['/api/sessions/kept/summary', { summary: 'Edited' }]]) {
      const [status, answer] = await request('PUT', urlPath, body);
      assert.equal(status, 500, urlPath);
      assert.match(answer.error, /^EISDIR/, urlPath);
    }
    assert.deepEqual(await request('GET', '/api/wip'), [200, marks]);

    // A later save writes the whole state, so it would save a change that had failed
    fs.rmdirSync(inRoot('session-state.json.tmp'));
    await request('PUT', '/api/sessions/later/status', { status: 'wip' });
    const { later, ...others } = saved();
    assert.equal(later.status, 'wip');
    assert.deepEqual(others, before);
  });
});

describe('POST /api/restore/:id', () => {
  const RESTORE = '/api/restore/abc';

  /** An executable on the server's PATH that runs `code` under Node. */
  const stub = (name, code) =>
    fs.writeFileSync(inRoot('bin', name), `#!${process.execPath}\n${code}\n`, { mode: 0o700 });

  /**
   * A server configured for `terminal`, whose PATH holds only stubs, so that no
   * real terminal can be found. With `installed`, the terminal is a stub that
   * records its arguments. The server notes each command it spawns before
   * spawning it, so the note is there as soon as the request is answered.
   */
  async function startWithTerminal(terminal, { installed = true } = {}) {
    configure({ terminal });
    fs.mkdirSync(inRoot('bin'));
    stub('which', `const path = require('node:path');
process.exit(require('node:fs').existsSync(path.join(__dirname, process.argv[2])) ? 0 : 1);`);
    if (installed) {
      stub(terminal, `const fs = require('node:fs');
fs.writeFileSync(__filename + '.tmp', JSON.stringify(process.argv.slice(2)));
fs.renameSync(__filename + '.tmp', __filename + '.args');`);
    }
    fs.appendFileSync(inRoot('no-network.js'), `
      const childProcess = require('node:child_process');
      const { spawn } = childProcess;
      childProcess.spawn = (command, ...rest) => {
        require('node:fs').appendFileSync(${JSON.stringify(inRoot('spawned'))}, command + '\\n');
        return spawn(command, ...rest);
      };
`);
    await start({ env: { PATH: inRoot('bin') } });
  }

  const spawned = () => (fs.existsSync(inRoot('spawned')) ? fs.readFileSync(inRoot('spawned'), 'utf8') : '');

  /** The arguments the terminal stub was run with, once it has recorded them. */
  async function launchedWith(terminal) {
    const file = inRoot('bin', `${terminal}.args`);
    for (const deadline = Date.now() + 5000; !fs.existsSync(file);) {
      assert.ok(Date.now() < deadline, `${terminal} was not run`);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  it('runs the resume command in the configured terminal', async () => {
    await startWithTerminal('alacritty');

    assert.deepEqual(await request('POST', RESTORE, { cwd: '/tmp/demo' }),
      [200, { success: true, sessionId: 'abc', cwd: '/tmp/demo', partial: false }]);
    assert.equal(spawned(), 'alacritty\n');
    assert.deepEqual(await launchedWith('alacritty'), ['-e', 'bash', '-c', "cd '/tmp/demo' && exec claude --resume 'abc'"]);
    assert.equal(await loggedErrors(), '');
  });

  it('opens the directory and gives the command for a terminal that cannot run one', async () => {
    await startWithTerminal('zeditor');

    assert.deepEqual(await request('POST', RESTORE, { cwd: '/tmp/demo' }), [200, {
      success: true, sessionId: 'abc', cwd: '/tmp/demo', partial: true, resumeCommand: 'claude --resume abc'
    }]);
    assert.deepEqual(await launchedWith('zeditor'), ['/tmp/demo']);
  });

  it('answers 400 without a cwd, and runs nothing', async () => {
    await startWithTerminal('alacritty');

    for (const body of [{}, { cwd: '' }, undefined]) {
      assert.deepEqual(await request('POST', RESTORE, body), [400, { error: 'cwd is required' }], JSON.stringify(body));
    }
    assert.equal(spawned(), '');
  });

  it('answers 500 when the terminal is not installed', async () => {
    await startWithTerminal('kitty', { installed: false });

    assert.deepEqual(await request('POST', RESTORE, { cwd: '/tmp/demo' }),
      [500, { error: '"kitty" not found on PATH. Is kitty installed?' }]);
  });

  it('answers 500 for a terminal it does not support', async () => {
    await startWithTerminal('none', { installed: false });

    const [status, { error }] = await request('POST', RESTORE, { cwd: '/tmp/demo' });
    assert.equal(status, 500);
    assert.match(error, /^Unsupported terminal: "none"/);
  });
});

describe('a server whose sessions and running processes cannot be read', () => {
  it('answers 500 with the reason on every route that needs them', async () => {
    configure({ terminal: 'none' }); // unsupported, so that no restore can open a terminal
    const claudeDir = inRoot('.claude');
    const failing = [path.join(claudeDir, 'projects', '-tmp-failing'), path.join(claudeDir, 'sessions')];
    write(path.join(claudeDir, 'projects', '-tmp-ok', 'ok.jsonl'), [user('ok', 0), reply('m-ok', 1, { model: 'claude-opus-5' })]);
    for (const dir of failing) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(inRoot('no-network.js'), `
      const fs = require('node:fs');
      const { readdirSync } = fs;
      fs.readdirSync = (dir, ...rest) => {
        if (${JSON.stringify(failing)}.includes(dir)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return readdirSync(dir, ...rest);
      };
`);
    await start();
    const unbuilt = { error: 'The sessions could not be read. The server log says why.' };

    for (const urlPath of ['/api/sessions', '/api/sessions/ok', '/api/machines', '/api/duplicates', '/api/stats',
      '/api/usage-stats', '/api/monthly-stats', '/api/wip', '/api/beads']) {
      assert.deepEqual(await request('GET', urlPath), [500, unbuilt], urlPath);
    }
    // The project list waits for a scan of its own, and gives that scan's error
    assert.deepEqual(await request('GET', '/api/projects'), [500, { error: 'EIO: i/o error' }]);
    assert.deepEqual(await request('POST', '/api/restore/ok', { cwd: '/tmp/ok' }), [500, unbuilt]);
    assert.deepEqual(await request('GET', '/api/active'), [500, { error: 'EIO: i/o error' }]);
    assert.match(await loggedErrors(), /^(Failed to scan sessions: EIO: i\/o error\n)+$/);
  });
});
