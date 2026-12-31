/**
 * Brings the session index up to date with the transcripts, history files,
 * Cowork metadata and prices it is made from. See "Refreshing" and "Staying
 * correct" in docs/designs/session-index.md.
 *
 * Each transaction either marks the sessions it affects or runs while
 * `derive_all` is set, so a refresh that stops at any point leaves work to
 * redo but never a session that is out of date without a mark.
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
const { getMeta, setMeta, transaction } = require('./session-index');

// A transaction ends at either limit, to keep the server answering
const BATCH_FILES = 200;
const BATCH_MS = 50;
const BATCH_MESSAGES = 10_000;

const nextTurn = () => new Promise(setImmediate);

// --- Prices ---

function currentPriceFingerprint() {
  const prices = JSON.stringify([pricing.getHistory(), config.get().pricing ?? null]);
  return crypto.createHash('sha256').update(prices).digest('hex');
}

/** Work out the cost of every stored message again, from its token counts. */
async function recalculateCosts(db) {
  const readBatch = db.prepare(`SELECT rowid AS id, model, ts, input, output, cache_read, cache_write, cache_write_1h, cost
    FROM messages WHERE rowid > ? AND input IS NOT NULL ORDER BY rowid LIMIT ${BATCH_MESSAGES}`);
  const setCost = db.prepare('UPDATE messages SET cost = ? WHERE rowid = ?');
  let rows = readBatch.all(0);
  while (rows.length > 0) {
    transaction(db, () => {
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
    });
    await nextTurn();
    rows = readBatch.all(rows.at(-1).id);
  }
}

/** Recalculate costs if prices are not those the index was priced with. Returns whether they were. */
async function updateCosts(db) {
  const fingerprint = currentPriceFingerprint();
  const stored = getMeta(db, 'priceFingerprint');
  if (stored === fingerprint) return false;
  if (stored !== null) {
    transaction(db, () => {
      setMeta(db, 'derive_all', '1');
      // Matches no prices, so an interrupted recalculation starts over
      setMeta(db, 'priceFingerprint', '');
    });
    await recalculateCosts(db);
  }
  setMeta(db, 'priceFingerprint', fingerprint);
  return stored !== null;
}

// --- Transcripts ---

/**
 * Write changes to files from the front of the queue in one transaction, up to
 * the batch limits. A change is { mainPath, write }: its session and what to do.
 */
function writeBatch(db, changes) {
  transaction(db, () => {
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

async function writeAll(db, changes) {
  while (changes.length > 0) {
    writeBatch(db, changes);
    await nextTurn();
  }
}

const logUnreadable = (filePath, reason) => console.error(`Error parsing ${filePath}: ${reason}`);

/** Store a transcript; one holding a value SQLite has no type for counts as unreadable. */
function storeReadable(db, listing, facts) {
  try {
    storeFile(db, listing, facts);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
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
async function updateFiles(db, listings, parseOptions) {
  const { toRead, changes, removed } = findChanges(db, listings);
  await writeAll(db, changes);

  let lastWrite = performance.now();
  await parseFiles(Array.from(toRead.keys()), (filePath, { facts = null, error, crashed }) => {
    if (error !== undefined) logUnreadable(filePath, error);
    // The file may not be at fault, so it stays out of date and is read again next time
    if (crashed) return;
    const listing = toRead.get(filePath);
    changes.push({ mainPath: listing.parentPath ?? filePath, write: () => storeReadable(db, listing, facts) });
    if (changes.length >= BATCH_FILES || performance.now() - lastWrite >= BATCH_MS) {
      writeBatch(db, changes);
      lastWrite = performance.now();
    }
  }, parseOptions);
  await writeAll(db, changes);
  return { parsed: toRead.size, removed };
}

// --- History ---

async function readHistory(historyPath) {
  try {
    return await buildHistoryIndex(historyPath);
  } catch (err) {
    console.error(`Error reading ${historyPath}: ${err.message}`);
    return {};
  }
}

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
    const ts = Number.isFinite(timestamp) ? timestamp : null;
    insert.run(sessionId, machine, after.get(sessionId), ts, textOrEmpty(project));
  }
}

/** Re-read each history.jsonl that is not the version last read, and forget those of machines that are gone. */
async function updateHistory(db, sources) {
  const versions = new Map(JSON.parse(getMeta(db, 'historyVersions') ?? '[]'));
  const replace = (machine, entries) => transaction(db, () => {
    replaceHistory(db, machine, entries);
    setMeta(db, 'historyVersions', JSON.stringify(Array.from(versions)));
  });

  const present = sources.filter((source) => source.kind !== 'cowork');
  for (const machine of Array.from(versions.keys())) {
    if (present.some((source) => source.machine === machine)) continue;
    versions.delete(machine);
    replace(machine, {});
  }
  for (const { machine, projectsDir } of present) {
    const historyPath = path.join(path.dirname(projectsDir), 'history.jsonl');
    const stat = fs.statSync(historyPath, { throwIfNoEntry: false });
    const version = JSON.stringify([historyPath, stat?.mtimeMs, stat?.size]);
    if (versions.get(machine) === version) continue;
    const entries = await readHistory(historyPath);
    versions.set(machine, version);
    replace(machine, entries);
  }
}

// --- The refresh ---

/**
 * Bring the index up to date with its sources, as sources.resolveSources gives
 * them. Sessions keep their previous rows until the last step replaces them in
 * one transaction. Only one refresh may run at a time in a process.
 * `parsed` counts the transcripts read, and `rebuilt` says that every session
 * was derived again. parseOptions are those of parseFiles.
 */
async function refreshIndex({ db }, { sources, localMachine = null, parseOptions = {} }) {
  const built = getMeta(db, 'built') === '1';
  if (!built) setMeta(db, 'derive_all', '1');
  const repriced = await updateCosts(db);
  const { parsed, removed } = await updateFiles(db, scanner.listTranscripts(sources), parseOptions);
  // Adding this index last takes about 0.9 s off a first build of 27,500 files
  if (!built) db.exec('CREATE INDEX IF NOT EXISTS messages_key ON messages (key)');
  await updateHistory(db, sources);
  const rebuilt = deriveSessions(db, { localMachine });
  if (!built) setMeta(db, 'built', '1');
  return { parsed, removed, repriced, rebuilt };
}

module.exports = { refreshIndex };
