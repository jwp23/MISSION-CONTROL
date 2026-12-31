const fs = require('node:fs');
const path = require('node:path');

const STATE_PATH = path.join(__dirname, '..', 'session-state.json');

let state = null;
let loadedPath = STATE_PATH;

/** Read the state file; later saves go to the same path. */
function load(statePath = STATE_PATH) {
  loadedPath = statePath;
  try {
    state = JSON.parse(fs.readFileSync(loadedPath, 'utf8'));
  } catch {
    state = { sessions: {} };
  }
  return state;
}

function get() {
  if (!state) load();
  return state;
}

function save() {
  fs.writeFileSync(loadedPath, JSON.stringify(get(), null, 2));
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
  const s = get();
  const result = {};
  for (const [id, entry] of Object.entries(s.sessions)) {
    if (entry.status === 'wip') {
      result[id] = entry;
    }
  }
  return result;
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
