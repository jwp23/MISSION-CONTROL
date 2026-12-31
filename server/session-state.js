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

/** The text parsed as a state, or null when it is not one. */
function parseState(text) {
  try {
    const parsed = JSON.parse(text);
    const sessions = parsed?.sessions;
    if (typeof sessions !== 'object' || !sessions || Array.isArray(sessions)) return null;
    return { ...parsed, sessions: sessionMap(sessions) };
  } catch {
    return null;
  }
}

/**
 * Read the state file; later saves go to the same path. A corrupt file is moved
 * aside so a save cannot overwrite it. Throws when the file cannot be read.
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
  state = parseState(text);
  if (!state) {
    const backupPath = `${loadedPath}.corrupt-${Date.now()}`;
    fs.renameSync(loadedPath, backupPath);
    console.warn(`session-state: ${loadedPath} is corrupt, moved to ${backupPath}`);
    state = { sessions: sessionMap() };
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
