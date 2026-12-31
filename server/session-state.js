const fs = require('node:fs');
const path = require('node:path');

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

/** Move the state file out of the way of later saves, and say why. */
function setAside(why) {
  const backupPath = `${loadedPath}.corrupt-${Date.now()}`;
  fs.renameSync(loadedPath, backupPath);
  console.warn(`session-state: ${loadedPath} ${why} moved to ${backupPath}`);
}

/**
 * Read the state file; later saves go to the same path. A corrupt file is moved
 * aside so a save cannot overwrite it, as is one with malformed entries, whose
 * others are saved again. Throws when the file cannot be read.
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
  state = parsed?.state ?? { sessions: sessionMap() };
  if (!parsed) {
    setAside('is corrupt,');
  } else if (parsed.malformed > 0) {
    setAside(`has ${parsed.malformed} malformed ${parsed.malformed === 1 ? 'entry' : 'entries'}, left out;`);
    save();
  }
  return state;
}

function get() {
  if (!state) load();
  return state;
}

function save() {
  // Renamed into place, so an interrupted write leaves the previous state whole
  const tmpPath = `${loadedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(get(), null, 2));
  fs.renameSync(tmpPath, loadedPath);
  return state;
}

/** Set or clear a session's status, keeping its edited summary. Returns null when nothing remains. */
function setStatus(sessionId, status, note) {
  const s = get();
  const summary = getSummary(sessionId);
  const updatedAt = new Date().toISOString();
  const kept = summary === null ? {} : { summary };
  if (status) {
    s.sessions[sessionId] = { ...kept, status, note: note || '', updatedAt };
  } else if (summary !== null) {
    s.sessions[sessionId] = { ...kept, updatedAt };
  } else {
    delete s.sessions[sessionId];
  }
  save();
  return s.sessions[sessionId] || null;
}

function getStatus(sessionId) {
  return get().sessions[sessionId] || null;
}

function getWipSessions() {
  return Object.fromEntries(Object.entries(get().sessions).filter(([, entry]) => entry.status === 'wip'));
}

function setSummary(sessionId, summary) {
  const s = get();
  if (!s.sessions[sessionId]) {
    s.sessions[sessionId] = {};
  }
  s.sessions[sessionId].summary = summary;
  s.sessions[sessionId].updatedAt = new Date().toISOString();
  save();
  return s.sessions[sessionId];
}

function getSummary(sessionId) {
  const entry = get().sessions[sessionId];
  return entry?.summary != null ? entry.summary : null;
}

module.exports = { load, get, save, setStatus, getStatus, getWipSessions, setSummary, getSummary };
