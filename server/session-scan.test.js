const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { shareRunning } = require('./session-scan');

/** A run that stays open until the test settles it. */
function controlledRun() {
  const runs = [];
  const run = () => new Promise((resolve, reject) => runs.push({ resolve, reject }));
  return { run, runs };
}

/** Lets every pending promise callback fire. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('shareRunning', () => {
  it('shares one run between calls made while it is running', async () => {
    const { run, runs } = controlledRun();
    const scan = shareRunning(run);

    const both = Promise.all([scan.start(), scan.start()]);
    await tick();
    assert.equal(runs.length, 1);

    runs[0].resolve('sessions');
    assert.deepEqual(await both, ['sessions', 'sessions']);
  });

  it('runs again once the last run has ended', async () => {
    let calls = 0;
    const scan = shareRunning(async () => ++calls);

    assert.equal(await scan.start(), 1);
    assert.equal(await scan.start(), 2);
  });

  it('is settled at once when nothing is running, and starts nothing', async () => {
    const { run, runs } = controlledRun();

    await shareRunning(run).settled();
    assert.equal(runs.length, 0);
  });

  it('is settled only when the running run ends', async () => {
    const { run, runs } = controlledRun();
    const scan = shareRunning(run);
    const started = scan.start();
    let settled = false;
    const waiting = scan.settled().then(() => { settled = true; });

    await tick();
    assert.equal(settled, false);

    runs[0].resolve();
    await Promise.all([started, waiting]);
    assert.equal(settled, true);
  });

  it('settles after a run that rejects, and runs again on the next start', async () => {
    const { run, runs } = controlledRun();
    const scan = shareRunning(run);
    const failed = assert.rejects(scan.start(), /unreadable/);
    const waiting = scan.settled();

    await tick();
    runs[0].reject(new Error('unreadable'));
    await Promise.all([failed, waiting]);

    const again = scan.start();
    await tick();
    assert.equal(runs.length, 2);
    runs[1].resolve('sessions');
    assert.equal(await again, 'sessions');
  });
});
