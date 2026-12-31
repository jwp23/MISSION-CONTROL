/**
 * Brings the session index up to date with the transcripts, history files,
 * Cowork metadata and prices it is made from. See "Refreshing" and "Staying
 * correct" in docs/designs/session-index.md.
 *
 * A refresh that stops at any point leaves work to redo, but never a session
 * that is out of date without a sign of it. A transaction that changes files or
 * history marks the sessions it affects or runs while `derive_all` is set.
 * `priceFingerprint` names the prices of the stored costs, and matches none
 * while they may be mixed. Another server can refresh the same file, at other
 * prices, between any two transactions, so each one checks these again.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const pricing = require('./pricing');
const scanner = require('./scanner');
const { parseFiles } = require('./parse-pool');
const { buildHistoryIndex, priceMessage } = require('./parser');
const { deriveSessions, markAffected, storeFile } = require('./index-derive');
const { getMeta, setMeta, transaction, savepoint, isDataError, withFewCheckpoints } = require('./session-index');

// A transaction ends at either limit, to keep the server answering
const BATCH_FILES = 200;
const BATCH_MS = 50;
const BATCH_MESSAGES = 10_000;

const MIXED_PRICES = '';

const nextTurn = () => new Promise(setImmediate);

// --- Prices ---

function currentPriceFingerprint() {
  const prices = JSON.stringify([pricing.getHistory(), config.get().pricing ?? null]);
  return crypto.createHash('sha256').update(prices).digest('hex');
}

/**
 * Work out the cost of every stored message again, from its token counts. Stops
 * when the price fingerprint is no longer `inProgress`: another server has begun
 * the same or stored costs of its own, and the next refresh will sort it out.
 */
async function recalculateCosts(db, inProgress) {
  let lastId = 0;
  while (lastId !== null) {
    lastId = recalculateBatch(db, lastId, inProgress);
    await nextTurn();
  }
}

/** Recalculate the messages that follow a rowid. Returns the last one's, or null when there is no more to do. */
function recalculateBatch(db, afterId, inProgress) {
  const readBatch = db.prepare(`SELECT rowid AS id, model, ts, input, output, cache_read, cache_write, cache_write_1h, cost
    FROM messages WHERE rowid > ? AND input IS NOT NULL ORDER BY rowid LIMIT ${BATCH_MESSAGES}`);
  const setCost = db.prepare('UPDATE messages SET cost = ? WHERE rowid = ?');
  return transaction(db, () => {
    if (getMeta(db, 'priceFingerprint') !== inProgress) return null;
    const rows = readBatch.all(afterId);
    for (const row of rows) {
      const cost = priceMessage({
        model: row.model,
        timestamp: row.ts,
        usage: {
          input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write,
          cacheWrite1h: row.cache_write_1h
        }
      });
      if (cost !== row.cost) setCost.run(cost, row.id);
    }
    return rows.at(-1)?.id ?? null;
  });
}

/** Recalculate costs if the index was priced with other prices. Returns whether it was. */
async function updateCosts(db, fingerprint) {
  // Matches no prices, so an interrupted recalculation starts over
  const inProgress = `recalculating ${crypto.randomUUID()}`;
  const outdated = transaction(db, () => {
    const stored = getMeta(db, 'priceFingerprint');
    if (stored === fingerprint) return false;
    setMeta(db, 'priceFingerprint', stored === null ? fingerprint : inProgress);
    return stored !== null;
  });
  if (!outdated) return false;

  await recalculateCosts(db, inProgress);
  transaction(db, () => {
    // Set last: another server may have derived sessions, and cleared it, part way
    setMeta(db, 'derive_all', '1');
    if (getMeta(db, 'priceFingerprint') === inProgress) setMeta(db, 'priceFingerprint', fingerprint);
  });
  return true;
}

// --- Transcripts ---

/**
 * Write changes to files from the front of the queue in one transaction, up to
 * the batch limits. A change is { mainPath, write }: its session and what to do.
 * `fingerprint` is of the prices that costs are stored with.
 */
function writeBatch(db, changes, fingerprint) {
  transaction(db, () => {
    if (getMeta(db, 'priceFingerprint') !== fingerprint) setMeta(db, 'priceFingerprint', MIXED_PRICES);
    const marking = getMeta(db, 'derive_all') !== '1';
    const marked = new Set();
    const start = performance.now();
    for (let n = 0; n < BATCH_FILES && changes.length > 0 && performance.now() - start < BATCH_MS; n++) {
      const { mainPath, write } = changes.shift();
      if (marking && !marked.has(mainPath)) {
        markAffected(db, mainPath);
        marked.add(mainPath);
      }
      write();
    }
    for (const mainPath of marked) markAffected(db, mainPath);
  });
}

async function writeAll(db, changes, fingerprint) {
  while (changes.length > 0) {
    writeBatch(db, changes, fingerprint);
    await nextTurn();
  }
}

const logUnreadable = (filePath, reason) => console.error(`Error parsing ${filePath}: ${reason}`);

/** Store a transcript; one holding values that the tables do not take counts as unreadable. */
function storeReadable(db, listing, facts) {
  try {
    savepoint(db, () => storeFile(db, listing, facts));
  } catch (err) {
    if (!isDataError(err)) throw err;
    logUnreadable(listing.path, err.message);
    storeFile(db, listing, null);
  }
}

function deleteFile(db, id) {
  // SQLite can give the id to another file, which must not inherit the messages
  db.prepare('DELETE FROM messages WHERE file_id = ?').run(id);
  db.prepare('DELETE FROM files WHERE id = ?').run(id);
}

/** What the source says about a transcript, which can change while the file does not. */
const sourceDetails = ({ machine, kind, encodedPath, cowork }) =>
  [machine, kind, encodedPath, cowork?.title ?? null, cowork?.folder ?? null];

const storedSourceDetails = (file) =>
  [file.machine, file.kind, file.encoded_path, file.cowork_title, file.cowork_folder];

function setSourceDetails(db, id, listing) {
  db.prepare('UPDATE files SET machine = ?, kind = ?, encoded_path = ?, cowork_title = ?, cowork_folder = ? WHERE id = ?')
    .run(...sourceDetails(listing), id);
}

/** Compare the listing with the stored files: the changes that need no reading, and the files to read. */
function findChanges(db, listings) {
  const stored = new Map(db.prepare(`SELECT id, path, main_path, machine, kind, encoded_path, cowork_title, cowork_folder,
    mtime_ms, size FROM files`).all().map((file) => [file.path, file]));
  const toRead = new Map();
  const changes = [];
  // Two Cowork metadata files can lead to one transcript; the last one describes it
  for (const listing of new Map(listings.map((l) => [l.path, l])).values()) {
    const file = stored.get(listing.path);
    stored.delete(listing.path);
    if (file?.mtime_ms !== listing.mtimeMs || file.size !== listing.size) {
      toRead.set(listing.path, listing);
    } else if (sourceDetails(listing).some((value, i) => value !== storedSourceDetails(file)[i])) {
      changes.push({ mainPath: file.main_path, write: () => setSourceDetails(db, file.id, listing) });
    }
  }
  for (const { id, main_path: mainPath } of stored.values()) {
    changes.push({ mainPath, write: () => deleteFile(db, id) });
  }
  return { toRead, changes, removed: stored.size };
}

/** Bring files and messages up to date with the transcripts. Returns how many were read and removed. */
async function updateFiles(db, listings, { fingerprint, parseOptions }) {
  const { toRead, changes, removed } = findChanges(db, listings);
  await writeAll(db, changes, fingerprint);

  let lastWrite = performance.now();
  await parseFiles(Array.from(toRead.keys()), (filePath, { facts = null, error, unread, crashed }) => {
    if (error !== undefined) logUnreadable(filePath, error);
    // What the file holds may be fine, so it stays out of date and is read again next time
    if (unread || crashed) return;
    const listing = toRead.get(filePath);
    changes.push({ mainPath: listing.parentPath ?? filePath, write: () => storeReadable(db, listing, facts) });
    if (changes.length >= BATCH_FILES || performance.now() - lastWrite >= BATCH_MS) {
      writeBatch(db, changes, fingerprint);
      lastWrite = performance.now();
    }
  }, parseOptions);
  await writeAll(db, changes, fingerprint);
  return { parsed: toRead.size, removed };
}

// --- History ---

const textOrEmpty = (value) => (typeof value === 'string' ? value : '');

/** Replace a machine's history rows, marking the sessions whose text is different. */
function replaceHistory(db, machine, entries) {
  const before = new Map(db.prepare('SELECT session_id, display FROM history WHERE machine IS ?').all(machine)
    .map((row) => [row.session_id, row.display]));
  const after = new Map(Object.entries(entries).map(([sessionId, entry]) => [sessionId, textOrEmpty(entry.display)]));
  const mark = db.prepare(`INSERT OR IGNORE INTO dirty_sessions
    SELECT path FROM files WHERE session_id = ? AND machine IS ? AND parent_path IS NULL`);
  for (const sessionId of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(sessionId) !== after.get(sessionId)) mark.run(sessionId, machine);
  }

  db.prepare('DELETE FROM history WHERE machine IS ?').run(machine);
  const insert = db.prepare('INSERT INTO history (session_id, machine, display, ts, project) VALUES (?, ?, ?, ?, ?)');
  for (const [sessionId, { timestamp, project }] of Object.entries(entries)) {
    const ts = Number.isSafeInteger(timestamp) ? timestamp : null;
    insert.run(sessionId, machine, after.get(sessionId), ts, textOrEmpty(project));
  }
}

/** The version of history.jsonl that each machine's rows come from. */
const readHistoryVersions = (db) => new Map(JSON.parse(getMeta(db, 'historyVersions') ?? '[]'));

/**
 * Re-read each history.jsonl that is not the version last read, and forget those
 * of machines that are gone. One that cannot be read is logged, and leaves the
 * rows and version of its machine as they are, so the next refresh tries again.
 */
async function updateHistory(db, sources) {
  const versions = readHistoryVersions(db);
  const replace = (machine, version, entries) => transaction(db, () => {
    replaceHistory(db, machine, entries);
    // Read again, since another server may have replaced the rows of other machines
    const current = readHistoryVersions(db);
    if (version === null) current.delete(machine);
    else current.set(machine, version);
    setMeta(db, 'historyVersions', JSON.stringify(Array.from(current)));
  });

  const present = sources.filter((source) => source.kind !== 'cowork');
  for (const machine of versions.keys()) {
    if (!present.some((source) => source.machine === machine)) replace(machine, null, {});
  }
  for (const { machine, projectsDir } of present) {
    const historyPath = path.join(path.dirname(projectsDir), 'history.jsonl');
    let version, entries;
    try {
      const stat = fs.statSync(historyPath, { throwIfNoEntry: false });
      version = JSON.stringify([historyPath, stat?.mtimeMs, stat?.size]);
      if (versions.get(machine) === version) continue;
      entries = stat ? await buildHistoryIndex(historyPath) : {};
    } catch (err) {
      console.error(`Error reading ${historyPath}: ${err.message}`);
      continue;
    }
    replace(machine, version, entries);
  }
}

// --- The refresh ---

async function runRefresh(db, { built, sources, localMachine, parseOptions }) {
  if (!built) setMeta(db, 'derive_all', '1');
  const fingerprint = currentPriceFingerprint();
  const repriced = await updateCosts(db, fingerprint);
  const { parsed, removed } = await updateFiles(db, scanner.listTranscripts(sources), { fingerprint, parseOptions });
  // Adding this index last takes about 0.9 s off a first build of 27,500 files
  if (!built) db.exec('CREATE INDEX IF NOT EXISTS messages_key ON messages (key)');
  await updateHistory(db, sources);
  const rebuilt = deriveSessions(db, { localMachine });
  if (!built) setMeta(db, 'built', '1');
  return { parsed, removed, repriced, rebuilt };
}

/**
 * Bring the index up to date with its sources, as sources.resolveSources gives
 * them. Sessions keep their previous rows until the last step replaces them in
 * one transaction. Only one refresh may run at a time in a process.
 * `parsed` counts the transcripts read, and `rebuilt` says that every session
 * was derived again. parseOptions are those of parseFiles.
 */
async function refreshIndex({ db }, { sources, localMachine = null, parseOptions = {} }) {
  const built = getMeta(db, 'built') === '1';
  const run = () => runRefresh(db, { built, sources, localMachine, parseOptions });
  return built ? run() : withFewCheckpoints(db, run);
}

module.exports = { refreshIndex };
