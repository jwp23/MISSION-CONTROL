/**
 * Sessions as the dashboard shows them, derived from the files and messages in
 * the index. A message can be in several transcripts: subagents repeat their
 * parent, resumed sessions repeat the original, and machines hold copies of
 * each other's history. Each message counts for one session only, by the rules
 * under "Counting each message once" in docs/designs/session-index.md.
 */

const path = require('node:path');
const { capTotal, tallyMessage } = require('./message-tally');
const { priceMessage } = require('./parser');
const { projectKey, displayNames, COWORK_KEY } = require('./project-key');
const { getMeta, setMeta, transaction } = require('./session-index');

const insertInto = (table, columns) =>
  `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;

const FILE_COLUMNS = ['path', 'parent_path', 'machine', 'kind', 'encoded_path', 'cowork_title', 'cowork_folder',
  'mtime_ms', 'size', 'session_id', 'session_name', 'cwd', 'first_ts', 'last_ts', 'summary', 'user_messages',
  'duration_ms', 'models', 'parsed_ok'];
const MESSAGE_COLUMNS = ['file_id', 'key', 'model', 'ts', 'synthetic', 'tool_calls', 'input', 'output',
  'cache_read', 'cache_write', 'cache_write_1h', 'cost'];
const SESSION_COLUMNS = ['id', 'path', 'session_id', 'machine', 'source', 'encoded_path', 'session_name', 'summary',
  'cwd', 'project_key', 'project_name', 'first_ts', 'last_ts', 'models', 'primary_model', 'mtime_ms', 'size',
  'input', 'output', 'cache_read', 'cache_write', 'cost', 'duration_ms', 'turn_count', 'tool_calls',
  'message_count', 'subagent_count', 'subagent_duration_ms', 'shadowed_by'];
const SESSION_MODEL_COLUMNS = ['session', 'model', 'input', 'output', 'cache_read', 'cache_write', 'cost',
  'sub_input', 'sub_output', 'sub_cache_read', 'sub_cache_write', 'sub_cost', 'sub_count'];

// --- Storing transcripts ---

const storeStatements = new WeakMap();

/** The statements of storeFile, prepared once per database since a first build runs them for every file. */
function storeStatementsFor(db) {
  if (!storeStatements.has(db)) {
    // An existing row keeps its id, which sessions refer to
    const updates = FILE_COLUMNS.slice(1).map((column) => `${column} = excluded.${column}`);
    storeStatements.set(db, {
      upsertFile: db.prepare(`${insertInto('files', FILE_COLUMNS)}
        ON CONFLICT (path) DO UPDATE SET ${updates.join(', ')} RETURNING id`),
      deleteMessages: db.prepare('DELETE FROM messages WHERE file_id = ?'),
      insertMessage: db.prepare(insertInto('messages', MESSAGE_COLUMNS))
    });
  }
  return storeStatements.get(db);
}

// The key of a message with an id always has a colon, so this one is never the same
const keyWithoutId = (fileId, position) => `#${fileId}.${position}`;

/**
 * Write the files and messages rows of one transcript, replacing earlier ones.
 * `listing` is an entry of scanner.listTranscripts; `facts` come from
 * parser.readTranscript, or are null when the transcript could not be read.
 * Runs inside the caller's transaction and marks nothing as affected.
 */
function storeFile(db, listing, facts) {
  const { upsertFile, deleteMessages, insertMessage } = storeStatementsFor(db);
  const { id } = upsertFile.get(
    listing.path, listing.parentPath, listing.machine, listing.kind, listing.encodedPath,
    listing.cowork?.title ?? null, listing.cowork?.folder ?? null, listing.mtimeMs, listing.size,
    facts?.sessionId ?? null, facts?.sessionName ?? null, facts?.cwd ?? null,
    facts?.firstTimestamp ?? null, facts?.lastTimestamp ?? null, facts?.summary ?? null,
    facts?.userMessageCount ?? null, facts?.durationMs ?? null, facts && JSON.stringify(facts.models),
    facts ? 1 : 0
  );
  deleteMessages.run(id);
  for (const [position, message] of (facts?.messages ?? []).entries()) {
    const { usage } = message;
    insertMessage.run(
      id, message.key ?? keyWithoutId(id, position), message.model, message.timestamp,
      message.synthetic ? 1 : 0, message.toolCalls,
      usage?.input ?? null, usage?.output ?? null, usage?.cacheRead ?? null, usage?.cacheWrite ?? null,
      usage?.cacheWrite1h ?? null, usage ? priceMessage(message) : null
    );
  }
}

// --- Finding the sessions a change affects ---

const DIRTY = 'IN (SELECT path FROM dirty_sessions)';

/** SQL that marks every session with the session id of the main transcripts that `match`. */
const markSameId = (match) => `
  INSERT OR IGNORE INTO dirty_sessions
  SELECT copy.path FROM files changed JOIN files copy ON copy.session_id = changed.session_id
  WHERE changed.path ${match} AND copy.parent_path IS NULL`;

/** SQL that marks every session holding a message of the sessions whose main transcripts `match`. */
const markSameMessages = (match) => `
  INSERT OR IGNORE INTO dirty_sessions
  SELECT holder.main_path FROM files holder WHERE holder.id IN (
    SELECT file_id FROM messages WHERE key IN (
      SELECT key FROM messages WHERE file_id IN (SELECT id FROM files WHERE main_path ${match})))`;

/**
 * Mark a session for rebuilding, with those sharing its session id or a message.
 * Call it before changing or removing any of the session's files, while the
 * index still shows what they shared, and after storing new ones. Runs inside
 * the caller's transaction.
 */
function markAffected(db, mainPath) {
  db.prepare('INSERT OR IGNORE INTO dirty_sessions VALUES (?)').run(mainPath);
  db.prepare(markSameId('= ?')).run(mainPath);
  db.prepare(markSameMessages('= ?')).run(mainPath);
}

/** Session ids come first: a copy that takes over brings the messages it shares with others. */
function widenDirtySessions(db) {
  db.exec(markSameId(DIRTY));
  db.exec(markSameMessages(DIRTY));
}

function markEverySession(db) {
  db.exec(`INSERT OR IGNORE INTO dirty_sessions SELECT path FROM sessions;
    INSERT OR IGNORE INTO dirty_sessions SELECT main_path FROM files`);
}

// --- Choosing between sessions ---

const compareText = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

// File times are compared in whole milliseconds; the path settles the rest
const byNewestFile = (a, b) => Math.round(b.mtime_ms) - Math.round(a.mtime_ms) || compareText(a.path, b.path);

/**
 * The order that decides between level copies: by source, then folder, then
 * newest file. findPlaces in index-queries.js puts winners in the same order in SQL.
 */
const byScanOrder = (a, b) =>
  (a.kind === 'cowork') - (b.kind === 'cowork')
  || String(a.machine).localeCompare(String(b.machine))
  || compareText(a.folder, b.folder)
  || byNewestFile(a, b);

/** Every readable transcript: main ones in scan order, and subagents by main path, newest first. */
function loadTranscripts(db) {
  const files = db.prepare(`SELECT id, path, parent_path, main_path, machine, kind, session_id, cwd, cowork_folder,
    first_ts, last_ts, mtime_ms FROM files WHERE parsed_ok = 1`).all();
  const mains = files.filter((file) => file.parent_path === null);
  for (const main of mains) {
    // Folders are read level by level, so a separator sorts before any other character
    main.folder = path.dirname(main.path).replaceAll(path.sep, '\0');
    main.projectKey = sessionProjectKey(main);
  }
  const subagents = Map.groupBy(files.filter((file) => file.parent_path !== null), (file) => file.parent_path);
  for (const group of subagents.values()) group.sort(byNewestFile);
  return { files, mains: mains.sort(byScanOrder), subagents };
}

function sessionProjectKey({ kind, cwd, cowork_folder: folder }) {
  if (kind !== 'cowork') return projectKey(cwd);
  return folder ? projectKey(folder) : COWORK_KEY;
}

/**
 * Machines by how much authority their transcripts carry: the local one, then
 * whichever has the most recent session, then by name. Timestamps of a single
 * session cannot decide, since a copied history ties on all of them. A machine
 * without any timestamps is left out.
 */
function orderMachines(db, localMachine) {
  const newest = new Map(db.prepare(`SELECT machine, max(last_ts) AS last_ts FROM files
    WHERE parsed_ok = 1 AND parent_path IS NULL AND session_id <> '' AND last_ts > 0 GROUP BY machine`)
    .all().map((row) => [row.machine, row.last_ts]));
  return Array.from(newest.keys()).sort((a, b) =>
    (b === localMachine) - (a === localMachine)
    || newest.get(b) - newest.get(a)
    || String(a).localeCompare(String(b)));
}

/** The transcript that stands for each session id: from the first machine, then with the latest activity. */
function chooseWinners(mains, machineOrder) {
  const rank = new Map(machineOrder.map((machine, i) => [machine, i]));
  const preferred = (a, b) => {
    const [rankA, rankB] = [rank.get(a.machine), rank.get(b.machine)];
    // The later copy wins when either machine has no rank
    if (rankA !== rankB) return rankA < rankB ? a : b;
    return (b.last_ts ?? 0) > (a.last_ts ?? 0) ? b : a;
  };
  const winners = new Map();
  for (const main of mains) {
    if (!main.session_id) continue;
    const other = winners.get(main.session_id);
    winners.set(main.session_id, other ? preferred(other, main) : main);
  }
  return winners;
}

/** Position of each counted session, by path, in the order they may claim a shared message. */
function orderClaims(mains, winners) {
  const counted = mains.filter((main) => !main.session_id || winners.get(main.session_id) === main);
  counted.sort((a, b) =>
    (a.first_ts ?? 0) - (b.first_ts ?? 0)
    || (a.last_ts ?? 0) - (b.last_ts ?? 0)
    || String(a.session_id).localeCompare(String(b.session_id)));
  return new Map(counted.map((main, i) => [main.path, i]));
}

/** For each message that several files hold, the first claim on it. */
function findFirstClaims(db, files, claims) {
  const claimOfFile = new Map(files.map((file) => [file.id, claims.get(file.main_path)]));
  const shared = db.prepare(`SELECT key, file_id FROM messages
    WHERE key IN (SELECT key FROM messages GROUP BY key HAVING count(*) > 1)`);
  const first = new Map();
  for (const { key, file_id: fileId } of shared.iterate()) {
    const claim = claimOfFile.get(fileId);
    const held = first.get(key);
    if (claim !== undefined && (held === undefined || claim < held)) first.set(key, claim);
  }
  return first;
}

// --- Building one session ---

function messageFromRow(row, fromSubagent) {
  return {
    model: row.model,
    synthetic: row.synthetic === 1,
    toolCalls: row.tool_calls,
    fromSubagent,
    usage: row.input === null ? null : {
      input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write, cost: row.cost
    }
  };
}

/**
 * Totals over a session's files, main one first, the messages they hold by key,
 * and the models with tokens in the order they are met: file by file,
 * and within a file by first use, which a message dropped as a repeat can be.
 */
function tallySession(files, readMessages) {
  const metrics = {
    totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCost: 0,
    turnCount: 0, toolCallCount: 0, messageCount: 0,
    // Without a prototype, since a transcript can name a model "constructor"
    tokensByModel: Object.create(null), subagentTokensByModel: Object.create(null)
  };
  const messages = new Map();
  const modelOrder = new Set();
  for (const file of files) {
    metrics.messageCount += file.user_messages;
    const usedInFile = new Set();
    for (const row of readMessages.all(file.id)) {
      if (row.input || row.output || row.cache_read || row.cache_write) usedInFile.add(row.model);
      if (messages.has(row.key)) continue;
      const message = messageFromRow(row, file.parent_path !== null);
      messages.set(row.key, message);
      tallyMessage(metrics, message);
    }
    for (const model of usedInFile) {
      if (metrics.tokensByModel[model]) modelOrder.add(model);
    }
  }
  return { metrics, messages, modelOrder };
}

/** The model with the most tokens, the first in modelOrder when level. */
function primaryModel(tokensByModel, modelOrder, models) {
  const total = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;
  const [first] = Array.from(modelOrder).sort((a, b) => total(tokensByModel[b]) - total(tokensByModel[a]));
  return first ?? models[0] ?? 'unknown';
}

/** The text from history.jsonl when it says more than the transcript's own summary. */
function displayedSummary(main, readHistory) {
  if (main.kind === 'cowork' || !main.session_id) return main.summary;
  const display = readHistory.get(main.session_id, main.machine)?.display ?? '';
  return display.length > main.summary.length ? display : main.summary;
}

const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
const tokenValues = (t = NO_TOKENS) => [...[t.input, t.output, t.cacheRead, t.cacheWrite].map(capTotal), t.cost];

/** A function that writes the rows of one session from its main transcript. */
function sessionWriter(db, { subagents, winners, claims, firstClaims, projectNames }) {
  const readFile = db.prepare('SELECT * FROM files WHERE id = ?');
  const readMessages = db.prepare(`SELECT key, model, synthetic, tool_calls, input, output, cache_read, cache_write, cost
    FROM messages WHERE file_id = ? ORDER BY rowid`);
  const readHistory = db.prepare('SELECT display FROM history WHERE session_id = ? AND machine IS ? ORDER BY rowid LIMIT 1');
  const insertSession = db.prepare(insertInto('sessions', SESSION_COLUMNS));
  const insertModel = db.prepare(insertInto('session_models', SESSION_MODEL_COLUMNS));

  return ({ id, path: mainPath, projectKey: key }) => {
    const main = readFile.get(id);
    const agents = (subagents.get(mainPath) ?? []).map((agent) => readFile.get(agent.id));
    const { metrics, messages, modelOrder } = tallySession([main, ...agents], readMessages);

    const modelsByAgent = agents.map((agent) => JSON.parse(agent.models));
    const models = Array.from(new Set([JSON.parse(main.models), ...modelsByAgent].flat()));
    const agentCounts = new Map();
    for (const model of modelsByAgent.flat()) agentCounts.set(model, (agentCounts.get(model) ?? 0) + 1);

    // Chosen from all the session holds, before other sessions claim their share
    const primary = primaryModel(metrics.tokensByModel, modelOrder, models);
    const claim = claims.get(mainPath);
    for (const [messageKey, message] of messages) {
      if (firstClaims.get(messageKey) < claim) tallyMessage(metrics, message, -1);
    }

    const winner = winners.get(main.session_id);
    const isCowork = main.kind === 'cowork';
    insertSession.run(
      id, mainPath, main.session_id, main.machine, isCowork ? 'cowork' : null, main.encoded_path,
      main.session_name ?? (main.cowork_title?.trim() || null), displayedSummary(main, readHistory),
      isCowork ? main.cowork_folder : main.cwd, key, projectNames.get(key), main.first_ts, main.last_ts,
      JSON.stringify(models), primary, main.mtime_ms, main.size,
      capTotal(metrics.totalInputTokens), capTotal(metrics.totalOutputTokens),
      capTotal(metrics.totalCacheReadTokens), capTotal(metrics.totalCacheWriteTokens),
      metrics.totalCost, main.duration_ms, metrics.turnCount, metrics.toolCallCount, metrics.messageCount,
      agents.length || null, agents.length ? capTotal(agents.reduce((sum, agent) => sum + agent.duration_ms, 0)) : null,
      winner && winner.id !== id ? winner.id : null
    );
    for (const model of new Set([...Object.keys(metrics.tokensByModel), ...agentCounts.keys()])) {
      insertModel.run(id, model, ...tokenValues(metrics.tokensByModel[model]),
        ...tokenValues(metrics.subagentTokensByModel[model]), agentCounts.get(model) ?? 0);
    }
  };
}

/** A project's name depends on which others exist, so it can change for sessions that did not. */
function renameProjects(db, projectNames) {
  const rename = db.prepare('UPDATE sessions SET project_name = ? WHERE project_key = ?');
  for (const { project_key: key, project_name: name } of
    db.prepare('SELECT DISTINCT project_key, project_name FROM sessions').all()) {
    if (projectNames.get(key) !== name) rename.run(projectNames.get(key), key);
  }
}

/**
 * Rebuild the sessions marked in dirty_sessions and those they affect, and clear
 * the marks, in one transaction. Every session is rebuilt with `all`, or when
 * `derive_all` is set in meta, which stands for a mark on each. A new order of
 * machines can change any session's winner, so it rebuilds everything too.
 * Returns whether every session was rebuilt.
 */
function deriveSessions(db, { localMachine = null, all = false } = {}) {
  return transaction(db, () => {
    const machines = orderMachines(db, localMachine);
    const everything = all || getMeta(db, 'derive_all') === '1'
      || getMeta(db, 'machineOrder') !== JSON.stringify(machines);
    if (!everything && !db.prepare('SELECT 1 FROM dirty_sessions LIMIT 1').get()) return false;
    if (everything) markEverySession(db);
    else widenDirtySessions(db);

    const { files, mains, subagents } = loadTranscripts(db);
    const winners = chooseWinners(mains, machines);
    const claims = orderClaims(mains, winners);
    const firstClaims = findFirstClaims(db, files, claims);
    const projectNames = displayNames(new Set(mains.map((main) => main.projectKey)));

    db.exec(`DELETE FROM session_models WHERE session IN (SELECT id FROM sessions WHERE path ${DIRTY});
      DELETE FROM sessions WHERE path ${DIRTY}`);
    const dirty = new Set(db.prepare('SELECT path FROM dirty_sessions').all().map((row) => row.path));
    const writeSession = sessionWriter(db, { subagents, winners, claims, firstClaims, projectNames });
    for (const main of mains) {
      if (dirty.has(main.path)) writeSession(main);
    }
    renameProjects(db, projectNames);
    db.exec("DELETE FROM dirty_sessions; DELETE FROM meta WHERE key = 'derive_all'");
    setMeta(db, 'machineOrder', JSON.stringify(machines));
    return everything;
  });
}

module.exports = { deriveSessions, markAffected, storeFile };
