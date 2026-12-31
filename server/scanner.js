const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const parser = require('./parser');
const { projectKey, displayNames, COWORK_KEY } = require('./project-key');
const { resolveWithin } = require('./paths');
const { withoutMessages } = require('./message-tally');

/**
 * Encode a project path to match Claude Code's directory naming
 * /home/user/projects/MyApp -> -home-user-projects-MyApp
 */
function encodeProjectPath(projectPath) {
  return projectPath.replaceAll('/', '-');
}

/**
 * List session JSONL files for a project.
 * Discovers both top-level session files and subagent files in
 * {uuid}/subagents/*.jsonl, linking subagents to their parent session.
 */
function listSessionFiles(sessionsDir, projectsDir = path.join(config.get().claudeDir, 'projects')) {
  // sessionsDir may be built from a user-supplied encoded path;
  // contain it within the source's projects dir
  const safeDir = resolveWithin(projectsDir, sessionsDir);
  if (!safeDir || !fs.existsSync(safeDir)) return [];

  const entries = fs.readdirSync(safeDir);
  const sessions = [];

  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const filePath = path.join(safeDir, entry);
    const stat = fs.statSync(filePath);
    // Skip tiny files (< 100 bytes)
    if (stat.size < 100) continue;

    const sessionId = entry.replace('.jsonl', '');
    sessions.push(
      {
        id: sessionId,
        filePath,
        size: stat.size,
        modified: stat.mtime,
        mtimeMs: stat.mtimeMs
      },
      ...listSubagentFiles(safeDir, sessionId)
    );
  }

  // Sort newest first
  return sessions.sort((a, b) => b.modified - a.modified);
}

/**
 * List a session's subagent JSONL files from {sessionsDir}/{sessionId}/subagents/.
 */
function listSubagentFiles(sessionsDir, sessionId) {
  const subagentsDir = path.join(sessionsDir, sessionId, 'subagents');
  if (!fs.existsSync(subagentsDir)) return [];

  const subagents = [];
  for (const subEntry of fs.readdirSync(subagentsDir)) {
    if (!subEntry.endsWith('.jsonl')) continue;
    const subPath = path.join(subagentsDir, subEntry);
    const subStat = fs.statSync(subPath);
    if (subStat.size < 100) continue;

    subagents.push({
      id: subEntry.replace('.jsonl', ''),
      filePath: subPath,
      size: subStat.size,
      modified: subStat.mtime,
      mtimeMs: subStat.mtimeMs,
      parentSessionId: sessionId
    });
  }
  return subagents;
}

/**
 * Get active Claude Code sessions (currently running)
 */
function getActiveSessions() {
  const cfg = config.get();
  const sessionsDir = path.join(cfg.claudeDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const active = [];
  const entries = fs.readdirSync(sessionsDir);

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, entry), 'utf8'));
      // Check if PID is still running
      try {
        process.kill(data.pid, 0); // Signal 0 tests existence
        active.push(data);
      } catch {
        // Process not running
      }
    } catch {
      continue;
    }
  }

  return active;
}

// Parsed sessions by machine and transcript path: key -> { version, parsed }
const sessionCache = new Map();

const cachedSessions = () => Array.from(sessionCache.values(), entry => entry.parsed);

/**
 * Merge a subagent's parsed metrics into a parent session object.
 */
function mergeSubagentMetrics(parent, subagent) {
  parent.subagentCount = (parent.subagentCount || 0) + 1;

  const pm = parent.metrics;
  const sm = subagent.metrics;

  pm.totalInputTokens += sm.totalInputTokens;
  pm.totalOutputTokens += sm.totalOutputTokens;
  pm.totalCacheReadTokens += sm.totalCacheReadTokens;
  pm.totalCacheWriteTokens += sm.totalCacheWriteTokens;
  pm.totalCost += sm.totalCost;
  if (!pm.subagentDurationMs) pm.subagentDurationMs = 0;
  pm.subagentDurationMs += sm.totalDurationMs;
  pm.turnCount += sm.turnCount;
  pm.toolCallCount += sm.toolCallCount;
  pm.messageCount += sm.messageCount;

  if (!pm.subagentTokensByModel) pm.subagentTokensByModel = {};
  if (!pm.subagentCountByModel) pm.subagentCountByModel = {};

  // Count this subagent once per model it used
  for (const model of subagent.models) {
    pm.subagentCountByModel[model] = (pm.subagentCountByModel[model] || 0) + 1;
  }

  for (const [model, tokens] of Object.entries(sm.tokensByModel)) {
    if (!pm.tokensByModel[model]) {
      pm.tokensByModel[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    }
    pm.tokensByModel[model].input += tokens.input;
    pm.tokensByModel[model].output += tokens.output;
    pm.tokensByModel[model].cacheRead += tokens.cacheRead;
    pm.tokensByModel[model].cacheWrite += tokens.cacheWrite;
    pm.tokensByModel[model].cost += tokens.cost;

    if (!pm.subagentTokensByModel[model]) {
      pm.subagentTokensByModel[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    }
    pm.subagentTokensByModel[model].input += tokens.input;
    pm.subagentTokensByModel[model].output += tokens.output;
    pm.subagentTokensByModel[model].cacheRead += tokens.cacheRead;
    pm.subagentTokensByModel[model].cacheWrite += tokens.cacheWrite;
    pm.subagentTokensByModel[model].cost += tokens.cost;
  }

  // Merge model list
  for (const model of subagent.models) {
    if (!parent.models.includes(model)) {
      parent.models.push(model);
    }
  }
}

/**
 * Recompute primaryModel from tokensByModel (highest total tokens wins).
 */
function computePrimaryModel(parsed) {
  const entries = Object.entries(parsed.metrics.tokensByModel);
  if (entries.length === 0) {
    parsed.primaryModel = parsed.models.length > 0 ? parsed.models[0] : 'unknown';
    return;
  }
  parsed.primaryModel = entries
    .toSorted((a, b) => {
      const totalA = a[1].input + a[1].output + a[1].cacheRead + a[1].cacheWrite;
      const totalB = b[1].input + b[1].output + b[1].cacheRead + b[1].cacheWrite;
      return totalB - totalA;
    })[0][0];
}

/**
 * Group subagent files by their parent session ID.
 */
function groupSubagentsByParent(subagentFiles) {
  const byParent = {};
  for (const sf of subagentFiles) {
    if (!byParent[sf.parentSessionId]) {
      byParent[sf.parentSessionId] = [];
    }
    byParent[sf.parentSessionId].push(sf);
  }
  return byParent;
}

/**
 * A subagent transcript can repeat messages the session already holds. Take
 * those out of the subagent's metrics and record the rest as the session's.
 */
function dropRepeatedMessages(parent, subagent) {
  const repeated = [];
  for (const [key, message] of subagent.messages) {
    if (parent.messages.has(key)) {
      repeated.push(message);
    } else {
      parent.messages.set(key, { ...message, fromSubagent: true });
    }
  }
  subagent.metrics = withoutMessages(subagent.metrics, repeated);
}

/**
 * Parse each subagent file and merge its metrics into the parent session.
 */
async function mergeSubagentFiles(parsed, subFiles) {
  for (const subFile of subFiles) {
    try {
      const subParsed = await parser.parseSessionFile(subFile.filePath);
      dropRepeatedMessages(parsed, subParsed);
      mergeSubagentMetrics(parsed, subParsed);
    } catch (err) {
      console.error(`Error parsing subagent ${subFile.filePath}: ${err.message}`);
    }
  }
}

/**
 * Enrich the session summary from the history index when its display
 * text is longer than the parsed summary.
 */
function applyHistorySummary(parsed, historyIndex) {
  if (!parsed.sessionId || !historyIndex[parsed.sessionId]) return;
  const histEntry = historyIndex[parsed.sessionId];
  if (histEntry.display && (!parsed.summary || parsed.summary.length < histEntry.display.length)) {
    parsed.summary = histEntry.display;
  }
}

/**
 * Parse all sessions for a project (with caching).
 * Subagent files are merged into their parent session's metrics.
 * The cache key of every session returned is added to visitedKeys.
 */
async function getProjectSessions(project, historyIndex, visitedKeys = new Set()) {
  const files = listSessionFiles(project.sessionsDir, project.projectsDir);
  const parentFiles = files.filter(f => !f.parentSessionId);
  const subagentsByParent = groupSubagentsByParent(files.filter(f => f.parentSessionId));

  const sessions = [];

  for (const file of parentFiles) {
    const subFiles = subagentsByParent[file.id] || [];
    // Version covers parent + all subagent mtimes for invalidation
    const subMtimes = subFiles.map(sf => sf.modified.getTime()).sort().join(',');
    const version = `${file.modified.getTime()}:${subMtimes}`;
    const cacheKey = `${project.machine ?? ''}:${file.filePath}`;
    const cached = sessionCache.get(cacheKey);
    if (cached?.version === version) {
      visitedKeys.add(cacheKey);
      sessions.push(cached.parsed);
      continue;
    }

    try {
      const parsed = await parser.parseSessionFile(file.filePath);

      await mergeSubagentFiles(parsed, subFiles);

      // Recompute primaryModel after merging
      computePrimaryModel(parsed);

      applyHistorySummary(parsed, historyIndex);
      parsed.machine = project.machine ?? null;
      parsed.projectKey = projectKey(parsed.cwd);
      parsed.encodedPath = project.encodedPath;
      parsed.fileSize = file.size;
      parsed.modified = file.modified;
      sessionCache.set(cacheKey, { version, parsed });
      visitedKeys.add(cacheKey);
      sessions.push(parsed);
    } catch (err) {
      console.error(`Error parsing ${file.filePath}: ${err.message}`);
    }
  }

  return sessions;
}

/**
 * The folders of a source that hold main transcripts, as getProjectSessions
 * takes them. Those of a Cowork source also have the session's metadata. Any
 * other source can name the `folders` to list, which are all of them otherwise.
 */
function listProjects(source) {
  if (source.kind === 'cowork') return listCoworkProjects(source);
  if (!fs.existsSync(source.projectsDir)) return [];
  return subdirectories(source.projectsDir).map(sessionsDir => ({
    machine: source.machine,
    projectsDir: source.projectsDir,
    encodedPath: path.basename(sessionsDir),
    sessionsDir
  })).filter(project => source.folders?.includes(project.encodedPath) ?? true);
}

/**
 * Cowork keeps one folder per session under <account>/<org>/: a Claude Code
 * transcript at <id>/.claude/projects/session/ and a sibling local_<id>-….json
 * holding the title and attached folders. <id> is the first eight characters
 * of that file's sessionId after the local_ prefix.
 */
function listCoworkProjects(source) {
  const projects = [];
  for (const orgDir of coworkOrgDirs(source.projectsDir)) {
    for (const entry of fs.readdirSync(orgDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith('local_') || !entry.name.endsWith('.json')) continue;
      const meta = readCoworkMeta(path.join(orgDir, entry.name));
      if (!meta) continue;
      const id = meta.sessionId.slice('local_'.length, 'local_'.length + 8);
      projects.push({
        machine: source.machine,
        projectsDir: source.projectsDir,
        encodedPath: null,
        sessionsDir: path.join(orgDir, id, '.claude', 'projects', 'session'),
        cowork: coworkDetails(meta)
      });
    }
  }
  return projects;
}

/**
 * Every transcript of the sources, from file metadata alone. Fields are those
 * the session index stores; parentPath is the main transcript of a subagent's.
 */
function listTranscripts(sources) {
  return sources.flatMap(source => listProjects(source).flatMap(project =>
    listSessionFiles(project.sessionsDir, project.projectsDir).map(file => ({
      path: file.filePath,
      // {project}/{id}/subagents/{agent}.jsonl belongs to {project}/{id}.jsonl
      parentPath: file.parentSessionId ? `${path.dirname(path.dirname(file.filePath))}.jsonl` : null,
      machine: source.machine ?? null,
      kind: source.kind ?? 'claude',
      encodedPath: project.encodedPath,
      mtimeMs: file.mtimeMs,
      size: file.size,
      cowork: project.cowork ?? null
    }))));
}

async function discoverCoworkSessions(source, visitedKeys) {
  const sessions = [];
  for (const project of listCoworkProjects(source)) {
    for (const parsed of await getProjectSessions(project, {}, visitedKeys)) {
      applyCoworkMeta(parsed, project.cowork);
      sessions.push(parsed);
    }
  }
  return sessions;
}

function coworkOrgDirs(root) {
  if (!fs.existsSync(root)) return [];
  return subdirectories(root).flatMap(subdirectories);
}

function subdirectories(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => path.join(dir, e.name));
}

/**
 * A session's Cowork metadata, or null (logged once) when the file is unusable.
 */
function readCoworkMeta(filePath) {
  try {
    const meta = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (typeof meta.sessionId !== 'string' || !meta.sessionId.startsWith('local_')) {
      throw new Error('sessionId missing');
    }
    return meta;
  } catch (err) {
    console.error(`Skipping Cowork session ${filePath}: ${err.message}`);
    return null;
  }
}

/**
 * The title and first attached folder in Cowork metadata, null where absent.
 */
function coworkDetails(meta) {
  const folder = Array.isArray(meta.userSelectedFolders) ? meta.userSelectedFolders[0] : null;
  return {
    title: typeof meta.title === 'string' ? meta.title : null,
    folder: typeof folder === 'string' ? folder : null
  };
}

/**
 * Overlay what the transcript cannot say: Cowork runs in a VM, so the
 * project comes from the attached folder and the name from the title.
 * getProjectSessions returns cached objects, so this runs again on them;
 * plain assignments keep that idempotent.
 */
function applyCoworkMeta(parsed, { title, folder }) {
  parsed.source = 'cowork';
  if (!parsed.sessionName && title?.trim()) parsed.sessionName = title.trim();
  parsed.cwd = folder;
  parsed.projectKey = parsed.cwd ? projectKey(parsed.cwd) : COWORK_KEY;
}

/**
 * Parse every session from every source. Sessions carry their machine and
 * cross-machine projectKey; projectName is chosen so collisions stay distinct.
 * Cached sessions this scan did not return are dropped.
 */
async function discoverSessions(sources, historyIndexes) {
  const sessions = [];
  const visitedKeys = new Set();
  for (const source of sources) {
    if (source.kind === 'cowork') {
      sessions.push(...await discoverCoworkSessions(source, visitedKeys));
      continue;
    }
    const historyIndex = historyIndexes.get(source.machine) || {};
    for (const project of listProjects(source)) {
      sessions.push(...await getProjectSessions(project, historyIndex, visitedKeys));
    }
  }
  for (const key of sessionCache.keys()) {
    if (!visitedKeys.has(key)) sessionCache.delete(key);
  }
  const names = displayNames(new Set(sessions.map(s => s.projectKey)));
  for (const s of sessions) s.projectName = names.get(s.projectKey);
  return sessions;
}

/**
 * Order machines by how much authority their transcripts carry: the local
 * machine first, then whoever has the most recent session, then by name so a
 * byte-identical copy still resolves the same way on every scan. Per-session
 * timestamps cannot decide this — a copied history ties on all of them.
 */
function sourcePrecedence(sessions, localMachine) {
  const newest = new Map();
  for (const s of sessions) {
    if (!s.sessionId) continue;
    const ts = s.lastTimestamp || 0;
    if (ts > (newest.get(s.machine) || 0)) newest.set(s.machine, ts);
  }
  const ranked = Array.from(newest.keys()).sort((a, b) => {
    if (a === b) return 0;
    if (a === localMachine) return -1;
    if (b === localMachine) return 1;
    return (newest.get(b) - newest.get(a)) || String(a).localeCompare(String(b));
  });
  return new Map(ranked.map((machine, rank) => [machine, rank]));
}

/**
 * Deduplicate sessions by sessionId. Across machines the higher-precedence
 * source wins; within one machine the latest lastTimestamp wins. Sessions
 * without a sessionId pass through unchanged.
 *
 * Returns the survivors plus every cross-machine duplicate that was dropped —
 * session ids are UUIDs, so sharing one across machines means a transcript
 * history was copied, which the caller should surface rather than bury.
 */
function dedupeBySessionId(sessions, { localMachine = null } = {}) {
  const precedence = sourcePrecedence(sessions, localMachine);
  const seen = new Map();
  const duplicates = [];

  for (const s of sessions) {
    // Sessions without sessionId pass through
    if (!s.sessionId) {
      continue;
    }

    const existing = seen.get(s.sessionId);
    if (!existing) {
      seen.set(s.sessionId, s);
      continue;
    }

    const winner = preferredSession(existing, s, precedence);
    if (existing.machine !== s.machine) {
      const loser = winner === s ? existing : s;
      duplicates.push({ sessionId: s.sessionId, machine: loser.machine, shadowedBy: winner.machine });
    }
    seen.set(s.sessionId, winner);
  }

  // Return deduped entries + all sessions without sessionId
  const deduped = Array.from(seen.values());
  for (const s of sessions) {
    if (!s.sessionId) {
      deduped.push(s);
    }
  }

  return { sessions: countMessagesOnce(deduped), duplicates };
}

/**
 * Resuming or forking a session copies earlier messages into the new
 * transcript. Each stays with the session that ended first; the others are
 * returned as copies with it removed, leaving the cached objects intact.
 */
function countMessagesOnce(sessions) {
  const oldestFirst = sessions.toSorted((a, b) =>
    (a.firstTimestamp || 0) - (b.firstTimestamp || 0)
    || (a.lastTimestamp || 0) - (b.lastTimestamp || 0)
    || String(a.sessionId).localeCompare(String(b.sessionId)));
  const claimed = new Set();
  const adjusted = new Map();

  for (const s of oldestFirst) {
    const repeated = [];
    for (const [key, message] of s.messages ?? []) {
      if (claimed.has(key)) repeated.push(message);
      else claimed.add(key);
    }
    if (repeated.length > 0) adjusted.set(s, { ...s, metrics: withoutMessages(s.metrics, repeated) });
  }

  return sessions.map(s => adjusted.get(s) ?? s);
}

function preferredSession(a, b, precedence) {
  const rankA = precedence.get(a.machine);
  const rankB = precedence.get(b.machine);
  if (rankA !== rankB) return rankA < rankB ? a : b;
  return (b.lastTimestamp || 0) > (a.lastTimestamp || 0) ? b : a;
}

/**
 * Aggregate metrics across multiple sessions
 */
function aggregateSessions(sessions) {
  const agg = {
    sessionCount: sessions.length,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalCost: 0,
    totalDurationMs: 0,
    totalTurns: 0,
    totalToolCalls: 0,
    totalMessages: 0,
    tokensByModel: {},
    subagentTokensByModel: {},
    subagentCountByModel: {},
    timeSavedMs: 0,
    totalSubagentCount: 0,
    totalSubagentDurationMs: 0
  };

  for (const s of sessions) {
    const m = s.metrics;
    agg.totalSubagentCount += (s.subagentCount || 0);
    agg.totalInputTokens += m.totalInputTokens;
    agg.totalOutputTokens += m.totalOutputTokens;
    agg.totalCacheReadTokens += m.totalCacheReadTokens;
    agg.totalCacheWriteTokens += m.totalCacheWriteTokens;
    agg.totalCost += m.totalCost;
    agg.totalDurationMs += m.totalDurationMs;
    agg.totalTurns += m.turnCount;
    agg.totalToolCalls += m.toolCallCount;
    agg.totalMessages += m.messageCount;
    agg.timeSavedMs += (s.timeSaved ? s.timeSaved.timeSavedMs : 0);
    agg.totalSubagentDurationMs += (s.metrics.subagentDurationMs || 0);

    for (const [model, tokens] of Object.entries(m.tokensByModel)) {
      if (!agg.tokensByModel[model]) {
        agg.tokensByModel[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
      }
      agg.tokensByModel[model].input += tokens.input;
      agg.tokensByModel[model].output += tokens.output;
      agg.tokensByModel[model].cacheRead += tokens.cacheRead;
      agg.tokensByModel[model].cacheWrite += tokens.cacheWrite;
      agg.tokensByModel[model].cost += tokens.cost;
    }

    for (const [model, count] of Object.entries(m.subagentCountByModel || {})) {
      agg.subagentCountByModel[model] = (agg.subagentCountByModel[model] || 0) + count;
    }

    for (const [model, tokens] of Object.entries(m.subagentTokensByModel || {})) {
      if (!agg.subagentTokensByModel[model]) {
        agg.subagentTokensByModel[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
      }
      agg.subagentTokensByModel[model].input += tokens.input;
      agg.subagentTokensByModel[model].output += tokens.output;
      agg.subagentTokensByModel[model].cacheRead += tokens.cacheRead;
      agg.subagentTokensByModel[model].cacheWrite += tokens.cacheWrite;
      agg.subagentTokensByModel[model].cost += tokens.cost;
    }
  }

  return agg;
}

module.exports = {
  resolveWithin,
  encodeProjectPath,
  listSessionFiles,
  listTranscripts,
  getActiveSessions,
  getProjectSessions,
  discoverSessions,
  discoverCoworkSessions,
  dedupeBySessionId,
  aggregateSessions,
  sessionCache,
  cachedSessions
};
