const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { rowOf, appendLine, refresh, setUpIndexes } = require('./index-harness');
const { LOCAL, minutes, user, reply, beside, machineDir, write, session, subagent } = require('./transcript-tree');

const { openAt, closeIndex, builtIndex, assertLikeNewBuild, logged } = setUpIndexes();

describe('transcripts with malformed values', () => {
  const malformed = {
    'text that is not a number': 'x', 'an object': { a: 1 }, 'a number too large to store': 1e17, 'a number beyond any': '1e999'
  };

  for (const [name, value] of Object.entries(malformed)) {
    it(`count ${name} as 0, and keep the rest`, async () => {
      const usage = { input_tokens: value, cache_creation_input_tokens: value, cache_creation: { ephemeral_1h_input_tokens: value } };
      const a = session('a', [
        user('a', 0), reply('m1', 1, { output: value, usage: { ...usage, cache_read_input_tokens: value } }), reply('m2', 2, { output: 7 }),
        { type: 'system', subtype: 'turn_duration', durationMs: value }, { type: 'system', subtype: 'turn_duration', durationMs: 4000 }
      ]);
      const b = session('b', [user('b', 0), reply('m3', 1)]);

      const index = await builtIndex();

      const { input, output, cache_read: cacheRead, cache_write: cacheWrite, cost, duration_ms: duration, turn_count: turns } = rowOf(index, a);
      assert.deepEqual([input, output, cacheRead, cacheWrite, duration, turns], [10, 7, 1000, 0, 4000, 2]);
      assert.ok(cost > 0);
      assert.equal(rowOf(index, b).output, 100);
      assert.deepEqual(logged(), []);
    });
  }

  it('keep a model whose name holds half a character', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const a = session('a', [user('a', 0), reply('m1', 1, { model: 'claude-\ud83d' })]);
    subagent(a, 'agent-1', [user('a', 1), reply('m2', 2, { model: 'claude-\ud83d' })]);

    assert.equal(rowOf(await builtIndex(), a).primary_model, 'claude-\ufffd');
    assert.equal(warn.mock.callCount(), 2);
    for (const call of warn.mock.calls) assert.match(call.arguments[0], /no rate for model "claude-\ufffd"/);
  });

  it('count a model that is not text as unknown', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const a = session('a', [user('a', 0), reply('m1', 1, { model: { not: 'text' } })]);

    const row = rowOf(await builtIndex(), a);

    assert.deepEqual([row.primary_model, row.output], ['unknown', 100]);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /no rate for model "unknown"/);
  });

  it('count digits in quotes as the number', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1, { output: '7' }), reply('m2', 1, { output: 1 })]);

    assert.equal(rowOf(await builtIndex(), a).output, 8);
  });

  it('count messages as one when their ids differ only in half a character', async () => {
    const a = session('a', [user('a', 0), reply('m\ud83d', 1), reply('m\ud83e', 2, { output: 7 })]);
    const b = session('b', [user('b', 0), reply('m1', 1)]);

    const index = await builtIndex();

    assert.deepEqual([rowOf(index, a).output, rowOf(index, b).output], [7, 100]);
    assert.deepEqual(logged(), []);
  });

  it('keep a message apart from one without an id, whatever its id is', async () => {
    const withId = (id, requestId) => {
      const line = reply(null, 1);
      return { ...line, requestId, message: { ...line.message, id } };
    };
    // File 1, position 0, with each separator a key could have
    const a = session('a', [reply(null, 1), withId('#1', '0'), withId('#1.0', ''), withId('#1.0', undefined)]);

    const index = await builtIndex();

    assert.equal(rowOf(index, a).id, 1);
    assert.equal(rowOf(index, a).output, 400);
    assert.deepEqual(logged(), []);
  });

  it('leave out times too far from the present to be true', async () => {
    const at = (timestamp) => ({ type: 'system', timestamp });
    const extremes = ['-271821-04-20T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '1999-12-31T23:59:59.999Z',
      '2100-01-01T00:00:00.000Z', 0, 1e15, 'no time'].map(at);
    const a = session('a', [...extremes, user('a', 0), reply('m1', 1), ...extremes]);
    const b = session('b', [...extremes, { ...reply('m2', 1), timestamp: '+275760-09-13T00:00:00.000Z' }]);

    const index = await builtIndex();

    const times = (file) => {
      const { first_ts: first, last_ts: last, duration_ms: duration } = rowOf(index, file);
      return [first, last, duration];
    };
    assert.deepEqual(times(a), [minutes(0), minutes(1), 60_000]);
    assert.deepEqual(times(b), [null, null, 0]);
    assert.equal(index.db.prepare("SELECT ts FROM messages WHERE key LIKE 'm2:%'").get().ts, null);
    assert.deepEqual(logged(), []);
  });

  it('have at most the longest duration that can be stored exactly', async () => {
    const turns = Array(9100).fill({ type: 'system', subtype: 'turn_duration', durationMs: 1e12 });
    const a = session('a', [user('a', 0), reply('m1', 1), ...turns]);
    for (const name of ['agent-1', 'agent-2']) subagent(a, name, [reply(`m-${name}`, 1), ...turns]);

    const row = rowOf(await builtIndex(), a);

    assert.deepEqual([row.duration_ms, row.subagent_duration_ms], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
    assert.deepEqual(logged(), []);
  });
});

describe('transcripts that cannot be read', () => {
  it('are logged once, skipped, and read again when they change', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const b = session('b', [user('b', 0), reply('m2', 1)]);
    const text = fs.readFileSync(a, 'utf8');
    write(a, [null]);
    fs.appendFileSync(a, ' '.repeat(100)); // large enough to be listed

    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);

    assert.equal(rowOf(index, a), undefined);
    assert.equal(rowOf(index, b).output, 100);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl.*null/);

    fs.writeFileSync(a, text);
    appendLine(a, reply('m3', 2));
    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 200);
    await assertLikeNewBuild(index);
  });

  it('are tried again at every refresh while they cannot be opened, keeping what was known', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0), reply(`m-${id}`, 1)]));
    fs.chmodSync(a, 0);
    const index = await builtIndex();
    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);

    appendLine(b, reply('m3', 2));
    fs.chmodSync(b, 0);
    assert.equal((await refresh(index)).parsed, 2);
    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);
    assert.equal(logged().length, 3);
    for (const line of logged()) assert.match(line, /[ab]\.jsonl.*EACCES/);

    for (const file of [a, b]) fs.chmodSync(file, 0o600);
    assert.equal((await refresh(index)).parsed, 2);
    assert.deepEqual([a, b].map((file) => rowOf(index, file).output), [100, 200]);
    await assertLikeNewBuild(index);
  });

  it('come back with a source that vanished after it was listed', async () => {
    const files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = openAt();
    const workerScript = beside('late-worker.js'); // starts once the files are listed
    fs.writeFileSync(workerScript, `
      require('node:fs').renameSync(${JSON.stringify(machineDir(LOCAL))}, ${JSON.stringify(beside('away'))});
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);

    await refresh(index, { parseOptions: { workers: 1, workerScript } });
    assert.deepEqual(files.map((file) => rowOf(index, file)), Array(25).fill(undefined));
    assert.equal(logged().length, 25);

    fs.renameSync(beside('away'), machineDir(LOCAL));
    assert.equal((await refresh(index)).parsed, 25);
    await assertLikeNewBuild(index);
  });

  it('include one holding a value the index cannot store', async () => {
    const a = session('a', [user({ not: 'an id' }, 0), reply('m1', 1)]);
    const b = session('b', [user('b', 0), reply('m2', 1)]);

    const index = await builtIndex();
    assert.equal((await refresh(index)).parsed, 0);

    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 100]);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl/);
  });

  it('include one that breaks a rule of the tables, leaving nothing of it', async () => {
    const [a, b] = ['a', 'b'].map((id) => session(id, [user(id, 0), reply(`m-${id}`, 1)]));
    const index = await builtIndex();
    index.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.key LIKE 'refused%'
      BEGIN SELECT RAISE(ABORT, 'refused by a rule'); END`);

    for (const file of [a, b]) appendLine(file, reply(`n-${file}`, 2));
    appendLine(a, reply('refused', 3));
    await refresh(index);

    assert.deepEqual([rowOf(index, a), rowOf(index, b).output], [undefined, 200]);
    assert.equal(index.db.prepare('SELECT parsed_ok FROM files WHERE path = ?').get(a).parsed_ok, 0);
    assert.equal(index.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /a\.jsonl: refused by a rule/);
    assert.equal((await refresh(index)).parsed, 0);
  });

  it('do not include one that the index has no room for, which fails the refresh', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();
    const { page_count: pages } = index.db.prepare('PRAGMA page_count').get();
    index.db.exec(`PRAGMA max_page_count = ${pages + 2}`);
    for (let n = 0; n < 1000; n++) appendLine(a, reply(`n${n}`, 2));

    await assert.rejects(refresh(index), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    assert.equal(rowOf(index, a).output, 100);
    assert.deepEqual(logged(), []);

    index.db.exec('PRAGMA max_page_count = 100000');
    assert.equal((await refresh(index)).parsed, 1);
    assert.equal(rowOf(index, a).output, 100_100);
    await assertLikeNewBuild(index);
  });

  it('do not include links that lead nowhere, which are left out', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const loop = path.join(path.dirname(a), 'loop.jsonl');
    fs.symlinkSync(loop, loop);

    assert.equal(rowOf(await builtIndex(), a).output, 100);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /loop\.jsonl.*ELOOP/);
  });

  it('are retried when it was the worker that died, keeping what was known', async () => {
    const files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = await builtIndex();
    const workerScript = beside('doomed-worker.js');
    fs.writeFileSync(workerScript, `
      require('node:worker_threads').parentPort.on('message', (file) => {
        if (file === ${JSON.stringify(files[3])}) process.exit(3);
      });
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);
    for (const [i, file] of files.entries()) appendLine(file, reply(`n${i}`, 2));

    assert.equal((await refresh(index, { parseOptions: { workers: 2, workerScript } })).parsed, 25);

    assert.deepEqual([files[3], files[4]].map((file) => rowOf(index, file).output), [100, 200]);
    assert.equal(logged().length, 1);
    assert.match(logged()[0], /s3\.jsonl.*exited with code 3/);

    // On its own the file would be read by the calling thread, and could end the server
    assert.equal((await refresh(index, { parseOptions: { workerScript } })).parsed, 1);
    assert.equal(rowOf(index, files[3]).output, 100);
    assert.equal(logged().length, 2);
    assert.match(logged()[1], /s3\.jsonl.*exited with code 3/);

    assert.equal((await refresh(index)).parsed, 1);
    await assertLikeNewBuild(index);
  });
});

describe('checkpoints', () => {
  const FEW = 50_000;
  const USUAL = 1000;
  const interval = ({ db }) => db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint;
  const walSize = () => fs.statSync(beside('index.db-wal')).size;

  /** The checkpoint intervals in force while a refresh runs, and its result. */
  async function watch(index) {
    const seen = new Set();
    let running = true;
    const job = refresh(index).finally(() => { running = false; });
    while (running) {
      seen.add(interval(index));
      await new Promise(setImmediate);
    }
    return { seen: [...seen], result: await job };
  }

  it('are few during a first build, which leaves an empty write-ahead log', async () => {
    const files = Array.from({ length: 30 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = openAt(beside('index.db'));

    const first = await watch(index);

    assert.deepEqual([first.seen, first.result.parsed], [[FEW], 30]);
    assert.deepEqual([interval(index), walSize()], [USUAL, 0]);

    for (const file of files) appendLine(file, reply('n', 2));
    const second = await watch(index);

    assert.deepEqual([second.seen, second.result.parsed], [[USUAL], 30]);
    assert.ok(walSize() > 0);
    await assertLikeNewBuild(index);
  });

  it('do not wait at the end of a first build for a server that is reading', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const index = openAt(beside('index.db'));
    const reader = openAt(beside('index.db'));
    reader.db.exec('BEGIN');
    reader.db.prepare('SELECT count(*) FROM files').get();

    const start = performance.now();
    await refresh(index);
    const elapsed = performance.now() - start;
    reader.db.exec('ROLLBACK');

    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
    assert.equal(index.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    await assertLikeNewBuild(index);
  });

  it('are as usual again after a first build that failed', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const index = openAt(beside('index.db'));
    index.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'power cut'); END");

    await assert.rejects(refresh(index), /power cut/);

    assert.deepEqual([interval(index), walSize()], [USUAL, 0]);
  });
});

describe('an interrupted refresh', () => {
  // Each stops the work at a later point
  const stops = {
    'while storing files': 'BEFORE INSERT ON files',
    'before the sessions are derived': 'BEFORE INSERT ON sessions',
    'before the index is marked as built': "BEFORE INSERT ON meta WHEN NEW.key = 'built'"
  };

  /** Fail a refresh of the index file at `stop`, and reopen the file. */
  async function interrupt(file, stop) {
    const index = openAt(file);
    index.db.exec(`CREATE TEMP TRIGGER stop ${stop} BEGIN SELECT RAISE(ABORT, 'power cut'); END`);
    await assert.rejects(refresh(index), /power cut/);
    closeIndex(index);
    return openAt(file);
  }

  for (const [when, stop] of Object.entries(stops)) {
    it(`${when} of a first build is made good by the next`, async () => {
      session('a', [user('a', 0), reply('m1', 1)]);
      session('b', [user('b', 1), reply('m1', 1), reply('m2', 2)]);

      const index = await interrupt(beside('index.db'), stop);

      assert.equal((await refresh(index)).rebuilt, true);
      await assertLikeNewBuild(index);
    });
  }

  it('before changed sessions are derived is made good by the next, which reads no file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const b = session('b', [user('b', 1), reply('m1', 1), reply('m2', 2)]);
    const first = openAt(beside('index.db'));
    await refresh(first);
    closeIndex(first);
    fs.rmSync(a);
    appendLine(b, reply('m3', 3));

    const index = await interrupt(beside('index.db'), stops['before the sessions are derived']);
    assert.equal(rowOf(index, a).output, 100);

    assert.deepEqual(await refresh(index), { parsed: 0, removed: 0, repriced: false, rebuilt: false });
    await assertLikeNewBuild(index);
  });
});
