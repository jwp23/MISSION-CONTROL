const fs = require('node:fs');
const path = require('node:path');
const { linkTarget, writeJson, writeTmp } = require('./atomic-json');

const STATE_PATH = path.join(__dirname, '..', 'session-state.json');

let state = null;
let loadedPath = STATE_PATH;

/**
 * Sessions keyed by id, with no prototype: ids come from the URL, and one such
 * as "__proto__" must be an ordinary key.
 */
function sessionMap(entries) {
  return Object.assign(Object.create(null), entries);
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTextOrAbsent = (value) => value === undefined || value === null || typeof value === 'string';
const isEntry = (entry) => isObject(entry) && isTextOrAbsent(entry.status) && isTextOrAbsent(entry.summary);

/** The text parsed as a state, and how many malformed entries that leaves out; null when it is not a state. */
function parseState(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed?.sessions)) return null;
  const entries = Object.entries(parsed.sessions);
  const usable = entries.filter(([, entry]) => isEntry(entry));
  return {
    state: { ...parsed, sessions: sessionMap(Object.fromEntries(usable)) },
    malformed: entries.length - usable.length
  };
}

/** Move the state in `file`, where `loadedPath` leads, out of the way of later saves, and say why. */
function setAside(file, why) {
  const backupPath = `${file}.corrupt-${Date.now()}`;
  fs.renameSync(file, backupPath);
  console.warn(`session-state: ${loadedPath} ${why} moved to ${backupPath}`);
}

/**
 * Read the state file; later saves go to the same path. A corrupt file is moved
 * aside so a save cannot overwrite it, as is one with malformed entries, whose
 * others are saved again. Throws, keeping the state in memory, when the file
 * cannot be read or those others cannot be saved.
 */
function load(statePath = STATE_PATH) {
  loadedPath = statePath;
  let text;
  try {
    text = fs.readFileSync(loadedPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    state = { sessions: sessionMap() };
    return state;
  }
  const parsed = parseState(text);
  const file = linkTarget(loadedPath); // a symlink stays where it is
  if (!parsed) {
    setAside(file, 'is corrupt,');
  } else if (parsed.malformed > 0) {
    // Written before the file is set aside, so a failed write leaves the file where it is
    const tmpPath = writeTmp(file, parsed.state);
    setAside(file, `has ${parsed.malformed} malformed ${parsed.malformed === 1 ? 'entry' : 'entries'}, left out;`);
    fs.renameSync(tmpPath, file);
  }
  state = parsed?.state ?? { sessions: sessionMap() };
  return state;
}

function get() {
  if (!state) load();
  return state;
}

/**
 * Save the state with one session's entry replaced, or removed when `entry` is
 * null. The state in memory changes only once the file has, so a save that
 * throws changes neither.
 */
function saveEntry(sessionId, entry) {
  const sessions = sessionMap(get().sessions);
  if (entry) {
    sessions[sessionId] = entry;
  } else {
    delete sessions[sessionId];
  }
  const next = { ...get(), sessions };
  writeJson(loadedPath, next);
  state = next;
  return entry;
}

/** Set or clear a session's status, keeping its edited summary. Returns null when nothing remains. */
function setStatus(sessionId, status, note) {
  const summary = getSummary(sessionId);
  const updatedAt = new Date().toISOString();
  const kept = summary === null ? {} : { summary };
  if (status) return saveEntry(sessionId, { ...kept, status, note: note || '', updatedAt });
  return saveEntry(sessionId, summary === null ? null : { ...kept, updatedAt });
}

function getStatus(sessionId) {
  return get().sessions[sessionId] || null;
}

function getWipSessions() {
  return Object.fromEntries(Object.entries(get().sessions).filter(([, entry]) => entry.status === 'wip'));
}

function setSummary(sessionId, summary) {
  return saveEntry(sessionId, { ...getStatus(sessionId), summary, updatedAt: new Date().toISOString() });
}

function getSummary(sessionId) {
  const entry = get().sessions[sessionId];
  return entry?.summary != null ? entry.summary : null;
}

module.exports = { load, get, setStatus, getStatus, getWipSessions, setSummary, getSummary };
