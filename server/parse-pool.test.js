const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseFiles } = require('./parse-pool');

const WORKER_SCRIPT = path.join(__dirname, 'parse-worker.js');

let dir;
let files;

/** A transcript whose size grows with the number of user messages */
function writeTranscript(name, messageCount) {
  const line = JSON.stringify({
    type: 'user', sessionId: name, timestamp: '2026-01-01T00:00:00Z', message: { content: 'please fix the build' }
  });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${line}\n`.repeat(messageCount));
  return file;
}

/** A worker that behaves like the real one until it is handed `doomed` */
function writeDoomedWorker(name, doomed, death) {
  const script = path.join(dir, `${name}.js`);
  fs.writeFileSync(script, `
    require('node:worker_threads').parentPort.on('message', file => {
      if (file === ${JSON.stringify(doomed)}) { ${death}; }
    });
    require(${JSON.stringify(WORKER_SCRIPT)});
  `);
  return script;
}

async function collect(paths, options) {
  const calls = [];
  await parseFiles(paths, (file, result) => calls.push([file, result]), options);
  return calls;
}

/** Workers started while `job` runs */
async function workersStartedBy(job) {
  const started = [];
  const record = worker => started.push(worker);
  process.on('worker', record);
  try {
    await job(started);
    // The 'worker' event is emitted on a later tick than the constructor
    await new Promise(setImmediate);
  } finally {
    process.off('worker', record);
  }
  return started;
}

function assertEachOnce(calls, paths) {
  assert.deepEqual(calls.map(([file]) => file).sort(), [...paths].sort());
}

function assertParsed(calls) {
  for (const [file, result] of calls) {
    assert.equal(result.error, undefined, file);
    assert.equal(result.facts.sessionId, path.basename(file, '.jsonl'));
  }
}

describe('parseFiles', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-pool-'));
    files = Array.from({ length: 30 }, (_, i) => writeTranscript(`session-${i}`, i + 1));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports the facts of every path exactly once', async () => {
    const calls = await collect(files, { workers: 2 });

    assertEachOnce(calls, files);
    assertParsed(calls);
    for (const [file, result] of calls) {
      assert.equal(result.facts.userMessageCount, files.indexOf(file) + 1);
    }
  });

  it('gives an error result for a missing file and parses the others', async () => {
    const missing = path.join(dir, 'missing.jsonl');
    const paths = [...files, missing];

    const calls = await collect(paths, { workers: 2 });

    assertEachOnce(calls, paths);
    const [, result] = calls.find(([file]) => file === missing);
    assert.match(result.error, /ENOENT/);
    assert.equal(result.crashed, undefined);
    assertParsed(calls.filter(([file]) => file !== missing));
  });

  for (const [where, count] of [['calling thread', 3], ['workers', 30]]) {
    it(`tells a file that could not be read from one that could not be parsed on the ${where}`, async () => {
      const missing = path.join(dir, 'missing.jsonl');
      const malformed = path.join(dir, 'malformed.jsonl');
      fs.writeFileSync(malformed, 'null\n');

      const results = new Map(await collect([...files.slice(0, count), missing, malformed], { workers: 2 }));

      assert.equal(results.get(missing).unread, true);
      assert.match(results.get(malformed).error, /null/);
      assert.equal(results.get(malformed).unread, undefined);
    });
  }

  it('takes no other message of a worker for a result', async () => {
    // node --watch has every worker post which modules it loads
    const workerScript = path.join(dir, 'watched-worker.js');
    fs.writeFileSync(workerScript, `
      const { parentPort } = require('node:worker_threads');
      const report = () => parentPort.postMessage({ 'watch:require': [__filename] });
      report();
      parentPort.on('message', report);
      require(${JSON.stringify(WORKER_SCRIPT)});
    `);

    const calls = await collect(files, { workers: 2, workerScript });

    assertEachOnce(calls, files);
    assertParsed(calls);
  });

  it('hands out the largest files first', async () => {
    const calls = await collect(files, { workers: 1 });

    assert.deepEqual(calls.map(([file]) => file), files.toReversed());
  });

  const deaths = [
    ['exits', 'process.exit(3)', /exited with code 3/],
    ['throws', "throw new Error('worker blew up')", /worker blew up/]
  ];
  for (const [name, death, expected] of deaths) {
    it(`reports the file in hand when a worker ${name}, and finishes the rest`, async () => {
      const doomed = files[20];
      const workerScript = writeDoomedWorker(name, doomed, death);

      // One worker, so the rest can only finish on a replacement
      const calls = await collect(files, { workers: 1, workerScript });

      assertEachOnce(calls, files);
      const [, result] = calls.find(([file]) => file === doomed);
      assert.match(result.error, expected);
      assert.equal(result.crashed, true);
      assertParsed(calls.filter(([file]) => file !== doomed));
    });
  }

  it('reports every file when no worker can start', async () => {
    const workerScript = path.join(dir, 'no-such-worker.js');

    const calls = await collect(files, { workers: 2, workerScript });

    assertEachOnce(calls, files);
    for (const [, result] of calls) assert.match(result.error, /Cannot find module/);
  });

  it('resolves only after every worker has exited', async () => {
    let threadIds;

    const started = await workersStartedBy(async live => {
      await collect(files, { workers: 2 });
      threadIds = live.map(worker => worker.threadId);
    });

    assert.equal(started.length, 2);
    // A thread id becomes -1 once the thread has exited
    assert.deepEqual(threadIds, [-1, -1]);
  });

  it('reads up to 20 files on the calling thread', async () => {
    const few = files.slice(0, 20);
    let calls;

    const started = await workersStartedBy(async () => {
      calls = await collect([...few.slice(1), path.join(dir, 'missing.jsonl')]);
    });

    assert.equal(started.length, 0);
    assert.equal(calls.length, 20);
    assertParsed(calls.slice(0, 19));
    assert.match(calls[19][1].error, /ENOENT/);
  });

  it('resolves for an empty list', async () => {
    assert.deepEqual(await collect([], { workers: 2 }), []);
  });

  for (const [where, count] of [['calling thread', 3], ['workers', 30]]) {
    it(`rejects when onResult throws with files on the ${where}`, async () => {
      let calls = 0;
      const job = parseFiles(files.slice(0, count), () => {
        calls++;
        throw new Error('database is gone');
      }, { workers: 2 });

      await assert.rejects(job, /database is gone/);
      assert.equal(calls, 1);
    });
  }
});
