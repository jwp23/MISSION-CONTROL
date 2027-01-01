/**
 * What the API routes ask of the session index. See "Session table" and
 * "Queries" in docs/designs/session-index.md.
 *
 * `overrides` is the `sessions` map of session-state.js: status, note and edited
 * summary by session id. Queries see it through TEMP tables, which are never
 * part of the index file.
 */

const os = require('node:os');
const { hasBeads } = require('./beads');
const { calculateTimeSaved } = require('./cost');
const { localPath } = require('./project-key');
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

  -- Place of each session, copies that lost left out, in the order findPlaces gives them
  CREATE TEMP TABLE places (session INTEGER PRIMARY KEY, place INTEGER NOT NULL);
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
  db.function('day_of', { deterministic: true }, (ts, timeZone) => timerange.dayOf(ts, timeZone));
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

/** The machines in `table`, as JSON, in the order sources.js gives their sources. */
function machinesIn(db, table) {
  const machines = db.prepare(`SELECT DISTINCT machine FROM ${table}`).all().map((row) => row.machine);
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
    const search = { needle: page.q.toLowerCase(), machines: machinesIn(db, 'history') };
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

/** How many subagents used each model. */
const subagentsByModel = (models) =>
  Object.fromEntries(models.filter((m) => m.sub_count > 0).map((m) => [m.model, m.sub_count]));

/** Everything about one session with its own summary, or null when no transcript has the id. */
function sessionDetail(db, sessionId, { multiplier }) {
  const row = db.prepare(SESSION_BY_ID).get(sessionId);
  return row ? detailOf(db, row, multiplier) : null;
}

/** The same of the copy in one project folder, even one that lost to another; null when the folder has none. */
function sessionDetailInFolder(db, sessionId, encodedPath, { multiplier }) {
  const row = db.prepare(`SELECT * FROM sessions WHERE session_id = ? AND encoded_path = ?
    ORDER BY shadowed_by IS NOT NULL LIMIT 1`).get(sessionId, encodedPath);
  return row ? detailOf(db, row, multiplier) : null;
}

function detailOf(db, row, multiplier) {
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
        subagentCountByModel: subagentsByModel(models)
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

// --- Totals ---

/**
 * Fill `places`, which decides between projects of equal size and the order
 * models are listed in. A folder's newest transcript comes first, a winner has
 * the place of its first copy, and sessions without an id come last. Otherwise
 * this is byScanOrder in index-derive.js, in SQL; change both together.
 */
function findPlaces(db) {
  // Without its file name, a path is as good as the folder of a Cowork session, which has no encoded_path
  db.prepare(`INSERT INTO places
    SELECT winner, min(position) FROM (
      SELECT coalesce(shadowed_by, sessions.id) AS winner, row_number() OVER (
        ORDER BY coalesce(session_id, '') = '', source IS 'cowork', machines.key,
          coalesce(encoded_path, rtrim(sessions.path, replace(sessions.path, '/', ''))),
          round(mtime_ms) DESC, sessions.path) AS position
      FROM sessions JOIN json_each(:machines) machines ON machines.value IS sessions.machine)
    GROUP BY winner`).run({ machines: machinesIn(db, 'sessions') });
}

// Values of `met`: the place of the session, then of the model in it. Below 2^53, the most a
// JavaScript number holds, for 2^25 sessions
const MODEL_MET = '(place << 28) + used.rowid';

/** Per-model totals of the sessions in scope, by the value of the `grouping` column. */
function modelTotals(db, scope, grouping) {
  const rows = db.prepare(`SELECT ${grouping} AS group_key, model,
      total(used.input) AS input, total(used.output) AS output, total(used.cache_read) AS cache_read,
      total(used.cache_write) AS cache_write, total(used.cost) AS cost,
      total(sub_input) AS sub_input, total(sub_output) AS sub_output, total(sub_cache_read) AS sub_cache_read,
      total(sub_cache_write) AS sub_cache_write, total(sub_cost) AS sub_cost, total(sub_count) AS sub_count,
      min(${MODEL_MET}) FILTER (WHERE used.input + used.output + used.cache_read + used.cache_write > 0) AS met,
      min(${MODEL_MET}) FILTER (WHERE sub_input + sub_output + sub_cache_read + sub_cache_write > 0) AS sub_met
    FROM sessions JOIN places ON places.session = sessions.id JOIN session_models used ON used.session = sessions.id
    WHERE ${IN_SCOPE} GROUP BY group_key, model`).all(scopeValues(scope));
  return Map.groupBy(rows, (row) => row.group_key);
}

/** Metrics added up over sessions, in the shape every route gives them. */
function aggregateOf(sums, models, multiplier) {
  const byFirstUse = models.toSorted((a, b) => a.met - b.met);
  const bySubagentUse = models.toSorted((a, b) => a.sub_met - b.sub_met);
  return {
    sessionCount: sums.session_count,
    totalInputTokens: sums.input,
    totalOutputTokens: sums.output,
    totalCacheReadTokens: sums.cache_read,
    totalCacheWriteTokens: sums.cache_write,
    totalCost: sums.cost,
    totalDurationMs: sums.duration_ms,
    totalTurns: sums.turn_count,
    totalToolCalls: sums.tool_calls,
    totalMessages: sums.message_count,
    tokensByModel: tokensByModel(byFirstUse),
    subagentTokensByModel: tokensByModel(bySubagentUse, 'sub_'),
    subagentCountByModel: subagentsByModel(bySubagentUse),
    timeSavedMs: calculateTimeSaved(sums.duration_ms, multiplier).timeSavedMs,
    totalSubagentCount: sums.subagent_count,
    totalSubagentDurationMs: sums.subagent_duration_ms
  };
}

/**
 * The sessions in scope added up by the value of a column, largest group first.
 * With 'NULL' as `grouping` there is one group, even when no session is in scope.
 */
function aggregateBy(db, scope, grouping, multiplier) {
  return withTempTables(db, () => {
    findPlaces(db);
    const models = modelTotals(db, scope, grouping);
    const groups = db.prepare(`SELECT ${grouping} AS group_key, max(project_name) AS project_name,
        count(DISTINCT project_key) AS project_count, count(*) AS session_count,
        total(input) AS input, total(output) AS output, total(cache_read) AS cache_read,
        total(cache_write) AS cache_write, total(cost) AS cost, total(duration_ms) AS duration_ms,
        total(turn_count) AS turn_count, total(tool_calls) AS tool_calls, total(message_count) AS message_count,
        total(subagent_count) AS subagent_count, total(subagent_duration_ms) AS subagent_duration_ms
      FROM sessions JOIN places ON places.session = sessions.id
      WHERE ${IN_SCOPE} ${grouping === 'NULL' ? '' : 'GROUP BY group_key'}
      ORDER BY session_count DESC, min(place)`).all(scopeValues(scope));
    return groups.map((sums) => ({
      key: sums.group_key,
      projectName: sums.project_name,
      projectCount: sums.project_count,
      aggregate: aggregateOf(sums, models.get(sums.group_key) ?? [], multiplier)
    }));
  });
}

/** Metrics added up over all sessions in scope, and how many projects they are in. */
function totals(db, scope, { multiplier }) {
  const [{ aggregate, projectCount }] = aggregateBy(db, scope, 'NULL', multiplier);
  return { ...aggregate, projectCount };
}

/** Where a project is on this machine, if it is, and whether it tracks beads there. */
function folderOf(key, homeDir) {
  const dir = localPath(key, homeDir);
  return { localPath: dir, hasBeads: dir !== null && hasBeads(dir) };
}

/** Projects as the sidebar lists them, across machines, the one with most sessions first. */
function projectRows(db, scope, { multiplier, homeDir = os.homedir() }) {
  return aggregateBy(db, scope, 'project_key', multiplier).map(({ key, projectName, aggregate }) => ({
    key, name: projectName, sessionCount: aggregate.sessionCount, aggregate, ...folderOf(key, homeDir)
  }));
}

/**
 * Every project's name and folder, without totals, which take ten times as long. Copies
 * that lost count too: their project can have beads here though its sessions are elsewhere.
 */
function projectFolders(db, { homeDir = os.homedir() } = {}) {
  return db.prepare(`SELECT project_key AS key, max(project_name) AS name FROM sessions
    GROUP BY project_key ORDER BY count(*) DESC, project_key`).all()
    .map(({ key, name }) => ({ key, name, ...folderOf(key, homeDir) }));
}

/** Totals per machine, by name. Empty when the only source is this machine's own, which has no name. */
function machineRows(db, scope, { multiplier }) {
  return aggregateBy(db, scope, 'machine', multiplier).filter(({ key }) => key !== null)
    .map(({ key, aggregate }) => ({ machine: key, sessionCount: aggregate.sessionCount, aggregate }))
    .sort((a, b) => a.machine.localeCompare(b.machine));
}

/** How many sessions of a machine lost to another machine's copy, by the machine that won, most first. */
function duplicateRows(db) {
  return db.prepare(`SELECT copy.machine, winner.machine AS shadowedBy, count(*) AS sessionCount
    FROM sessions copy JOIN sessions winner ON winner.id = copy.shadowed_by
    WHERE copy.machine IS NOT winner.machine
    GROUP BY copy.machine, winner.machine ORDER BY sessionCount DESC, copy.machine, winner.machine`).all()
    .map((row) => ({ ...row }));
}

// --- Charts ---

/** Usage per day, oldest first, for the days on which a session in scope started. Models are in order of name. */
function dailyRows(db, scope) {
  prepareConnection(db);
  // Materialized, so that day_of, the slow part, runs once per session. A start of 0 counts as none.
  const rows = db.prepare(`WITH started AS MATERIALIZED (
      SELECT id, day_of(first_ts, :timeZone) AS date, input + output + cache_read + cache_write AS session_tokens,
        cost, duration_ms
      FROM sessions WHERE ${IN_SCOPE} AND first_ts <> 0)
    SELECT date, NULL AS model, total(session_tokens) AS tokens, total(cost) AS cost, count(*) AS sessions,
      total(duration_ms) AS durationMs
    FROM started GROUP BY date
    UNION ALL
    SELECT date, model, total(used.input + used.output + used.cache_read + used.cache_write) AS tokens, NULL, NULL, NULL
    FROM started JOIN session_models used ON used.session = started.id GROUP BY date, model HAVING tokens > 0
    ORDER BY date, model`).all({ ...scopeValues(scope), timeZone: scope.timeZone });

  const days = [];
  for (const { model, ...usage } of rows) {
    // NULL sorts first, so a day comes before its models
    if (model === null) days.push({ ...usage, models: {} });
    else days.at(-1).models[model] = usage.tokens;
  }
  return days;
}

module.exports = {
  scopeOf, sessionPage, sessionDetail, sessionDetailInFolder, wipSessions, totals, projectRows, projectFolders,
  machineRows, duplicateRows, dailyRows
};
