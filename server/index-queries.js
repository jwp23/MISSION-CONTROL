/**
 * What the API routes ask of the session index. See "Session table" and
 * "Queries" in docs/designs/session-index.md.
 *
 * `overrides` is the `sessions` map of session-state.js: status, note and edited
 * summary by session id. Queries see it through TEMP tables, which are never
 * part of the index file.
 */

const { calculateTimeSaved } = require('./cost');
const { textOrder } = require('./session-page');
const timerange = require('./timerange');

// --- Scope ---

/** The sessions a request is about. A project or machine that is null does not limit them. */
function scopeOf(query) {
  const textOrNull = (value) => (value ? String(value) : null);
  return {
    project: textOrNull(query.project),
    machine: textOrNull(query.machine),
    range: timerange.parseRange(query),
    timeZone: timerange.toTimeZone(query.tz)
  };
}

/** SQL for the sessions in scope, copies that lost left out; its values come from scopeValues. */
const IN_SCOPE = `shadowed_by IS NULL
  AND (:project IS NULL OR project_key = :project)
  AND (:machine IS NULL OR machine = :machine)
  AND (:from IS NULL OR first_ts >= :from)
  AND (:to IS NULL OR first_ts <= :to)`;

const scopeValues = ({ project, machine, range }) => ({ project, machine, from: range.from, to: range.to });

// --- Finding and ordering the rows of the session table ---

// SQL by SORT_FIELDS of session-page.js; `text` columns sort by textOrder
const SORT_COLUMNS = {
  firstTimestamp: { sql: 'first_ts' },
  lastTimestamp: { sql: 'last_ts' },
  projectName: { sql: 'project_name', text: true },
  machine: { sql: 'machine', text: true },
  summary: { sql: 'shown_summary', text: true },
  primaryModel: { sql: 'primary_model', text: true },
  subagentCount: { sql: 'subagent_count' },
  totalTokens: { sql: 'input + output + cache_read + cache_write' },
  totalCost: { sql: 'cost' },
  durationMs: { sql: 'duration_ms' },
  turnCount: { sql: 'turn_count' }
};
// All that history says of a session without a transcript
const HISTORY_SORT_COLUMNS = { firstTimestamp: 'ts', summary: 'shown_summary' };

const TEMP_TABLES = `
  CREATE TEMP TABLE overrides (session_id TEXT PRIMARY KEY, status TEXT, summary TEXT);

  -- The rows that match a query, each from sessions.id or, without a transcript, history.rowid
  CREATE TEMP TABLE found (session_id TEXT, session INTEGER, history INTEGER, sort_value);

  -- Place of each sort_value in textOrder; the same for texts it holds equal
  CREATE TEMP TABLE text_ranks (text TEXT PRIMARY KEY, rank INTEGER NOT NULL) WITHOUT ROWID;
`;

/** The history of each session: the text of all machines, and the entry of the first in source order. */
const PROMPTS = `prompts AS MATERIALIZED (
  SELECT session_id, group_concat(display, char(10) ORDER BY source.key) AS text,
    history.rowid AS entry, display, ts, min(source.key)
  FROM history JOIN json_each(:machines) source ON source.value IS history.machine
  GROUP BY session_id)`;

const prepared = new WeakSet();

/** Add what the queries need to a connection, once. */
function prepareConnection(db) {
  if (prepared.has(db)) return;
  db.exec(TEMP_TABLES);
  // SQLite's own functions fold the case of ASCII letters only
  db.function('contains_text', { deterministic: true }, (text, lowerCased) =>
    (text?.toLowerCase().includes(lowerCased) ? 1 : 0));
  prepared.add(db);
}

/**
 * Run queries on one state of the index, whatever another server writes
 * meanwhile, and undo what they put in the TEMP tables.
 */
function withTempTables(db, work) {
  prepareConnection(db);
  db.exec('BEGIN');
  try {
    return work();
  } finally {
    // SQLite has already rolled back after some errors
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

function fillOverrides(db, overrides) {
  const insert = db.prepare('INSERT INTO overrides VALUES (?, ?, ?)');
  for (const [sessionId, { status, summary }] of Object.entries(overrides)) {
    insert.run(sessionId, status ?? null, summary ?? null);
  }
}

/** The machines that have history, as JSON, in the order sources.js gives their sources. */
function historyMachines(db) {
  const machines = db.prepare('SELECT DISTINCT machine FROM history').all().map((row) => row.machine);
  return JSON.stringify(machines.sort((a, b) => String(a).localeCompare(String(b))));
}

/** Put the sessions in scope that pass the page's filter and search in `found`. */
function findSessions(db, scope, { status, sort }, search) {
  db.prepare(`WITH ${PROMPTS}
    INSERT INTO found
    SELECT session_id, id, NULL, ${SORT_COLUMNS[sort].sql}
    FROM (SELECT sessions.*, overrides.status, coalesce(overrides.summary, sessions.summary) AS shown_summary,
        prompts.text AS history_text
      FROM sessions LEFT JOIN overrides USING (session_id) LEFT JOIN prompts USING (session_id))
    WHERE ${IN_SCOPE} AND (:status IS NULL OR status = :status)
      AND (:needle = '' OR contains_text(shown_summary, :needle) OR contains_text(session_name, :needle)
        OR contains_text(session_id, :needle) OR contains_text(history_text, :needle))`)
    .run({ ...scopeValues(scope), status, ...search });
}

/** Add the sessions to `found` that match and that history names but no transcript holds. */
function findHistoryOnly(db, { range }, { sort }, search) {
  db.prepare(`WITH ${PROMPTS}
    INSERT INTO found
    SELECT session_id, NULL, entry, ${HISTORY_SORT_COLUMNS[sort] ?? 'NULL'}
    FROM (SELECT prompts.*, coalesce(overrides.summary, prompts.display) AS shown_summary
      FROM prompts LEFT JOIN overrides USING (session_id))
    WHERE session_id NOT IN (SELECT session_id FROM sessions WHERE session_id IS NOT NULL)
      AND (:from IS NULL OR ts >= :from) AND (:to IS NULL OR ts <= :to)
      AND (contains_text(shown_summary, :needle) OR contains_text(session_id, :needle) OR contains_text(text, :needle))`)
    .run({ from: range.from, to: range.to, ...search });
}

/** SQLite has no such collation, so the texts are put in order here and sorted by their place in it. */
function rankTexts(db) {
  const texts = db.prepare('SELECT DISTINCT sort_value AS text FROM found WHERE sort_value IS NOT NULL').all()
    .map((row) => row.text).sort(textOrder.compare);
  const insert = db.prepare('INSERT INTO text_ranks VALUES (?, ?)');
  let rank = 0;
  for (const [i, text] of texts.entries()) {
    if (i > 0 && textOrder.compare(texts[i - 1], text) !== 0) rank = i;
    insert.run(text, rank);
  }
}

/** The part of `found` that is on the page. */
function foundOnPage(db, { sort, dir, offset, limit }) {
  const { text } = SORT_COLUMNS[sort];
  if (text) rankTexts(db);
  const order = text ? '(SELECT rank FROM text_ranks WHERE text = sort_value)' : 'sort_value';
  // Missing values are lowest in SQLite too
  return db.prepare(`SELECT session_id, session, history FROM found
    ORDER BY ${order} ${dir === 'asc' ? 'ASC' : 'DESC'}, session_id, session LIMIT ? OFFSET ?`).all(limit, offset);
}

// --- Rows as the API returns them ---

const sessionTokens = (row) => row.input + row.output + row.cache_read + row.cache_write;

/** What session-state.js adds to a row whose own summary is `summary`. */
const overridden = (override, summary) => ({
  summary: override?.summary ?? summary,
  status: override?.status ?? null,
  statusNote: override?.note ?? null
});

function tableRow(row, override, multiplier) {
  return {
    sessionId: row.session_id,
    sessionName: row.session_name || null,
    primaryModel: row.primary_model,
    models: JSON.parse(row.models),
    firstTimestamp: row.first_ts,
    lastTimestamp: row.last_ts,
    totalTokens: sessionTokens(row),
    totalCost: row.cost,
    durationMs: row.duration_ms,
    turnCount: row.turn_count,
    toolCallCount: row.tool_calls,
    subagentCount: row.subagent_count ?? undefined,
    timeSaved: calculateTimeSaved(row.duration_ms, multiplier),
    ...overridden(override, row.summary),
    machine: row.machine,
    projectKey: row.project_key,
    projectName: row.project_name,
    source: row.source ?? undefined
  };
}

/** A session without a transcript has no value for the other columns. */
function historyOnlyRow({ session_id: sessionId, display, project, ts }, override) {
  return { sessionId, project, firstTimestamp: ts ?? undefined, ...overridden(override, display) };
}

/**
 * One page of the session table, and how many rows there are in all. `page` is
 * what parsePageQuery returns. Rows known only from history are in it when it
 * searches and nothing they lack, such as a project, limits the query.
 */
function sessionPage(db, scope, page, { overrides, multiplier }) {
  return withTempTables(db, () => {
    fillOverrides(db, overrides);
    const search = { needle: page.q.toLowerCase(), machines: historyMachines(db) };
    findSessions(db, scope, page, search);
    if (page.q && !scope.project && !scope.machine && !page.status) findHistoryOnly(db, scope, page, search);

    const { total } = db.prepare('SELECT count(*) AS total FROM found').get();
    // An offset can be more than SQLite takes
    if (page.offset >= total) return { total, rows: [] };
    const readSession = db.prepare('SELECT * FROM sessions WHERE id = ?');
    const readHistory = db.prepare('SELECT * FROM history WHERE rowid = ?');
    const rows = foundOnPage(db, page).map(({ session_id: sessionId, session, history }) => (session === null
      ? historyOnlyRow(readHistory.get(history), overrides[sessionId])
      : tableRow(readSession.get(session), overrides[sessionId], multiplier)));
    return { total, rows };
  });
}

// --- Single sessions ---

const SESSION_BY_ID = 'SELECT * FROM sessions WHERE session_id = ? AND shadowed_by IS NULL';

/** Token totals by model; `prefix` is 'sub_' for the subagents' share. A model without tokens is left out. */
function tokensByModel(models, prefix = '') {
  const totals = {};
  for (const row of models) {
    const [input, output, cacheRead, cacheWrite, cost] =
      ['input', 'output', 'cache_read', 'cache_write', 'cost'].map((column) => row[prefix + column]);
    if (input || output || cacheRead || cacheWrite) totals[row.model] = { input, output, cacheRead, cacheWrite, cost };
  }
  return totals;
}

/** Everything about one session with its own summary, or null when no transcript has the id. */
function sessionDetail(db, sessionId, { multiplier }) {
  const row = db.prepare(SESSION_BY_ID).get(sessionId);
  if (!row) return null;
  const models = db.prepare('SELECT * FROM session_models WHERE session = ? ORDER BY rowid').all(row.id);
  const hasSubagents = row.subagent_count !== null;
  return {
    sessionId: row.session_id,
    sessionName: row.session_name,
    cwd: row.cwd,
    filePath: row.path,
    summary: row.summary,
    firstTimestamp: row.first_ts,
    lastTimestamp: row.last_ts,
    models: JSON.parse(row.models),
    primaryModel: row.primary_model,
    metrics: {
      totalInputTokens: row.input,
      totalOutputTokens: row.output,
      totalCacheReadTokens: row.cache_read,
      totalCacheWriteTokens: row.cache_write,
      totalCost: row.cost,
      totalDurationMs: row.duration_ms,
      turnCount: row.turn_count,
      toolCallCount: row.tool_calls,
      messageCount: row.message_count,
      tokensByModel: tokensByModel(models),
      ...(hasSubagents && {
        subagentDurationMs: row.subagent_duration_ms,
        subagentTokensByModel: tokensByModel(models, 'sub_'),
        subagentCountByModel: Object.fromEntries(models.filter((m) => m.sub_count > 0).map((m) => [m.model, m.sub_count]))
      })
    },
    timeSaved: calculateTimeSaved(row.duration_ms, multiplier),
    ...(hasSubagents && { subagentCount: row.subagent_count }),
    machine: row.machine,
    projectKey: row.project_key,
    encodedPath: row.encoded_path,
    fileSize: row.size,
    // A file's Date is its time to the nearest millisecond
    modified: new Date(Math.round(row.mtime_ms)),
    ...(row.source !== null && { source: row.source }),
    projectName: row.project_name
  };
}

/** The WIP marks by session id, each with where its session is; null when no transcript has the id. */
function wipSessions(db, overrides) {
  const findSession = db.prepare(SESSION_BY_ID);
  return Object.fromEntries(Object.entries(overrides).filter(([, entry]) => entry.status === 'wip')
    .map(([sessionId, entry]) => {
      const session = findSession.get(sessionId);
      return [sessionId, { ...entry, projectKey: session?.project_key ?? null, machine: session?.machine ?? null }];
    }));
}

module.exports = { scopeOf, sessionPage, sessionDetail, wipSessions };
