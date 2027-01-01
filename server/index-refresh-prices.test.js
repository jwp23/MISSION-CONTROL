const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const pricing = require('./pricing');
const { getMeta, setMeta } = require('./session-index');
const { deriveSessions } = require('./index-derive');
const { rowOf, appendLine, refresh, setUpIndexes } = require('./index-harness');
const { SONNET, LOCAL, user, reply, beside, session, coworkMeta, coworkSession, sourcesOnDisk } = require('./transcript-tree');

const { openAt, builtIndex, assertLikeNewBuild } = setUpIndexes();

describe('prices', () => {
  const rates = (output) => ({ input: 0, output, cacheRead: 0, cacheWrite: 0 });
  const raisePrice = (output) => pricing.getHistory().entries.push({ effectiveFrom: '2026-01-01', prices: { [SONNET]: rates(output) } });
  const repriced = { parsed: 0, removed: 0, repriced: true, rebuilt: true };

  it('from a changed history alter costs without reading a file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1), reply('m2', 1, { usage: null })]);
    const index = await builtIndex();

    raisePrice(1_000_000);

    assert.deepEqual(await refresh(index), repriced);
    assert.equal(rowOf(index, a).cost, 100);
    await assertLikeNewBuild(index);
    assert.equal((await refresh(index)).repriced, false);
  });

  it('from config.json alter costs without reading a file', async () => {
    const a = session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();

    config.get().pricing = { [SONNET]: rates(2_000_000) };

    assert.deepEqual(await refresh(index), repriced);
    assert.equal(rowOf(index, a).cost, 200);
    await assertLikeNewBuild(index);
  });

  it('are recalculated after an interruption, even when they are back to what they were', async () => {
    session('a', [user('a', 0), reply('m1', 1)]);
    const index = await builtIndex();
    raisePrice(1_000_000);
    index.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'power cut'); END");
    await assert.rejects(refresh(index), /power cut/);
    index.db.exec('DROP TRIGGER stop');

    pricing.getHistory().entries.pop();

    assert.equal((await refresh(index)).repriced, true);
    await assertLikeNewBuild(index);
  });
});

describe('two servers with different prices sharing an index file', () => {
  /** refreshIndex and pricing from a second copy of the server's modules, still at the first prices. */
  function serverWithOldPrices() {
    const own = Object.keys(require.cache).filter((file) => path.dirname(file) === __dirname);
    const kept = own.map((file) => [file, require.cache[file]]);
    for (const file of own) delete require.cache[file];
    const copy = { ...require('./index-refresh'), pricing: require('./pricing') };
    copy.pricing.init({ historyPath: beside('pricing-history.json') });
    for (const file of Object.keys(require.cache)) if (path.dirname(file) === __dirname) delete require.cache[file];
    for (const [file, module] of kept) require.cache[file] = module;
    return copy;
  }

  const raisePrice = () => pricing.getHistory().entries.push({
    effectiveFrom: '2026-01-01', prices: { [SONNET]: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }
  });
  let mine, theirs, files;

  beforeEach(async () => {
    files = Array.from({ length: 25 }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    [mine, theirs] = [openAt(beside('index.db')), openAt(beside('index.db'))];
    await refresh(mine);
  });

  /** A session with more messages than one batch recalculates, so the other server gets a turn part way. */
  const writeLongSession = () =>
    session('long', [user('long', 0), ...Array.from({ length: 10_050 }, (_, i) => reply(`long${i}`, 1, { output: 1 }))]);

  it('derives sessions at the new prices when the other derived some during the recalculation', async () => {
    const long = writeLongSession();
    await refresh(mine);
    raisePrice();

    const job = refresh(mine);
    deriveSessions(theirs.db, { localMachine: LOCAL });
    assert.notEqual(rowOf(mine, long).cost, 10_050);
    await job;

    assert.equal(rowOf(mine, long).cost, 10_050);
    await assertLikeNewBuild(mine);
  });

  it('stops recalculating when the other has started to', async () => {
    writeLongSession();
    await refresh(mine);
    raisePrice();
    const costOfLast = () => mine.db.prepare('SELECT cost FROM messages ORDER BY rowid DESC LIMIT 1').get().cost;
    const before = costOfLast();

    const job = refresh(mine);
    setMeta(theirs.db, 'priceFingerprint', 'of the other server');
    assert.equal((await job).repriced, false);

    // The rest would otherwise be at one server's prices and named as the other's
    assert.equal(costOfLast(), before);
    assert.equal(getMeta(theirs.db, 'priceFingerprint'), 'of the other server');
    await refresh(mine);
    await assertLikeNewBuild(mine);
  });

  it('corrects files the other stored at old prices after the recalculation', async () => {
    const old = serverWithOldPrices();
    const gate = beside('gate');
    const workerScript = beside('gated-worker.js');
    fs.writeFileSync(workerScript, `
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!require('node:fs').existsSync(${JSON.stringify(gate)})) Atomics.wait(pause, 0, 0, 5);
      require(${JSON.stringify(path.join(__dirname, 'parse-worker.js'))});
    `);
    for (const [i, file] of files.entries()) appendLine(file, reply(`n${i}`, 2));
    const options = { sources: sourcesOnDisk(), localMachine: LOCAL };

    const slow = old.refreshIndex(theirs, { ...options, parseOptions: { workers: 1, workerScript } });
    raisePrice();
    await refresh(mine);
    fs.writeFileSync(gate, '');
    await slow;

    assert.equal((await refresh(mine)).repriced, true);
    assert.equal(rowOf(mine, files[0]).cost, 200);
    await assertLikeNewBuild(mine);
  });

  it('ends at one set of prices when both recalculate at once', async () => {
    const old = serverWithOldPrices();
    old.pricing.getHistory().entries.pop();
    old.pricing.getHistory().entries.push({ effectiveFrom: '2026-01-01', prices: { [SONNET]: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 } } });
    raisePrice();

    await Promise.all([refresh(mine), old.refreshIndex(theirs, { sources: sourcesOnDisk(), localMachine: LOCAL })]);
    await refresh(mine);

    await assertLikeNewBuild(mine);
  });
});

describe('two servers changing the same files', () => {
  // More than one batch writes, so the other server gets a turn before the last
  const COUNT = 201;
  const newer = '/given/the/same/id.jsonl';
  const row = ({ db }) => ({ ...db.prepare('SELECT id, machine, cowork_title FROM files WHERE path = ?').get(newer) });

  /**
   * Refresh, and after the first batch have the other server replace a file that
   * is still to be changed, one of those `waiting`, by another with the same id.
   * Returns the id.
   */
  async function refreshDuringReplacement(index, waiting) {
    const other = openAt(beside('index.db'));
    const job = refresh(index);
    await new Promise(setImmediate);
    const left = other.db.prepare(`SELECT id FROM files WHERE ${waiting}`).all();
    assert.ok(left.length > 0 && left.length < COUNT, `${left.length} files are left`);
    const { id } = left.at(-1);
    other.db.prepare('DELETE FROM files WHERE id = ?').run(id);
    other.db.prepare("INSERT INTO files (id, path, machine, kind, mtime_ms, size) VALUES (?, ?, 'theirs', 'claude', 1, 100)").run(id, newer);
    await job;
    return id;
  }

  it('deletes no file that was given the id of one that is gone', async () => {
    const files = Array.from({ length: COUNT }, (_, i) => session(`s${i}`, [user(`s${i}`, 0), reply(`m${i}`, 1)]));
    const index = openAt(beside('index.db'));
    await refresh(index);
    for (const file of files) fs.rmSync(file);

    const id = await refreshDuringReplacement(index, 'true');

    assert.equal(row(index).id, id);
  });

  it('gives no file the details of one that had its id', async () => {
    const ids = Array.from({ length: COUNT }, (_, i) => String(i).padStart(8, '0'));
    for (const id of ids) coworkSession(id, { title: 'Before' }, [user(id, 0), reply(`m${id}`, 1)]);
    const index = openAt(beside('index.db'));
    await refresh(index);
    for (const id of ids) coworkMeta(id, { title: 'After' });

    const id = await refreshDuringReplacement(index, "cowork_title = 'Before'");

    assert.deepEqual(row(index), { id, machine: 'theirs', cowork_title: null });
  });
});
