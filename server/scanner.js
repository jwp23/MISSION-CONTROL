const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { DEAD_END_CODES, resolveWithin } = require('./paths');
const { trackUnreadable } = require('./unreadable-paths');

/**
 * Look at a path with `read`. One that is not there gives `fallback`, as do a
 * dead end, which is logged, and one that may not be read, which is noted in
 * `unreadable`. Any other error is thrown: the transcripts there may exist, and
 * leaving them out would have the index forget them.
 */
function look(filePath, unreadable, read, fallback) {
  try {
    return read(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || unreadable.note(filePath, err)) return fallback;
    if (!DEAD_END_CODES.has(err.code)) throw err;
    console.error(`Skipping ${filePath}: ${err.message}`);
    return fallback;
  }
}

/** The names in a folder, or with `withFileTypes` its entries. */
const listFolder = (dir, unreadable, options) => look(dir, unreadable, (d) => fs.readdirSync(d, options), []);

/** The metadata of a file, if there is one: it can be deleted once its folder is read, or be a link to nothing. */
const examine = (filePath, unreadable) =>
  look(filePath, unreadable, (f) => fs.statSync(f, { throwIfNoEntry: false }));

/**
 * List session JSONL files for a project.
 * Discovers both top-level session files and subagent files in
 * {uuid}/subagents/*.jsonl, linking subagents to their parent session.
 */
function listSessionFiles(sessionsDir, projectsDir = path.join(config.get().claudeDir, 'projects'),
  unreadable = trackUnreadable()) {
  // sessionsDir may be built from a user-supplied encoded path;
  // contain it within the source's projects dir
  const safeDir = resolveWithin(projectsDir, sessionsDir);
  if (!safeDir) return [];

  const entries = listFolder(safeDir, unreadable);
  const names = new Set(entries);
  const sessions = [];

  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const filePath = path.join(safeDir, entry);
    const stat = examine(filePath, unreadable);
    // Skip tiny files (< 100 bytes), but not the subagents of a session that is only out of reach
    const isListed = stat?.size >= 100;
    if (!isListed && !unreadable.hides(filePath)) continue;

    const sessionId = entry.replace('.jsonl', '');
    if (isListed) {
      sessions.push({
        id: sessionId,
        filePath,
        size: stat.size,
        modified: stat.mtime,
        mtimeMs: stat.mtimeMs
      });
    }
    // The listing already says which sessions have a folder, without looking on disk for each
    if (names.has(sessionId)) sessions.push(...listSubagentFiles(safeDir, sessionId, unreadable));
  }

  // Sort newest first
  return sessions.sort((a, b) => b.modified - a.modified);
}

/**
 * List a session's subagent JSONL files from {sessionsDir}/{sessionId}/subagents/.
 */
function listSubagentFiles(sessionsDir, sessionId, unreadable) {
  const subagentsDir = path.join(sessionsDir, sessionId, 'subagents');
  const subagents = [];
  for (const subEntry of listFolder(subagentsDir, unreadable)) {
    if (!subEntry.endsWith('.jsonl')) continue;
    const subPath = path.join(subagentsDir, subEntry);
    const subStat = examine(subPath, unreadable);
    if (!subStat || subStat.size < 100) continue;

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
 * Get active Claude Code sessions (currently running). Those out of reach for
 * lack of permission are left out, and noted in `unreadable`; by default nothing
 * is logged of them, since the dashboard asks every few seconds.
 */
function getActiveSessions(unreadable = trackUnreadable(() => {})) {
  const sessionsDir = path.join(config.get().claudeDir, 'sessions');
  const active = [];

  for (const entry of listFolder(sessionsDir, unreadable)) {
    if (!entry.endsWith('.json')) continue;
    const filePath = path.join(sessionsDir, entry);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      // Check if PID is still running
      try {
        process.kill(data.pid, 0); // Signal 0 tests existence
        active.push(data);
      } catch {
        // Process not running
      }
    } catch (err) {
      unreadable.note(filePath, err);
    }
  }

  return active;
}

/**
 * The folders of a source that hold main transcripts. Those of a Cowork source
 * also have the session's metadata. Any other source can name the `folders` to
 * list, which are all of them otherwise.
 */
function listProjects(source, unreadable) {
  if (source.kind === 'cowork') return listCoworkProjects(source, unreadable);
  return subdirectories(source.projectsDir, unreadable).map(sessionsDir => ({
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
function listCoworkProjects(source, unreadable) {
  const projects = [];
  for (const orgDir of coworkOrgDirs(source.projectsDir, unreadable)) {
    for (const entry of listFolder(orgDir, unreadable, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith('local_') || !entry.name.endsWith('.json')) continue;
      const meta = readCoworkMeta(path.join(orgDir, entry.name), unreadable);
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
 * Those out of reach for lack of permission are left out, and noted in `unreadable`.
 */
function listTranscripts(sources, unreadable = trackUnreadable()) {
  return sources.flatMap(source => listProjects(source, unreadable).flatMap(project =>
    listSessionFiles(project.sessionsDir, project.projectsDir, unreadable).map(file => ({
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

function coworkOrgDirs(root, unreadable) {
  return subdirectories(root, unreadable).flatMap(accountDir => subdirectories(accountDir, unreadable));
}

function subdirectories(dir, unreadable) {
  return listFolder(dir, unreadable, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => path.join(dir, e.name));
}

/**
 * A session's Cowork metadata, or null (logged once) when the file is unusable.
 */
function readCoworkMeta(filePath, unreadable) {
  try {
    const meta = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (typeof meta.sessionId !== 'string' || !meta.sessionId.startsWith('local_')) {
      throw new Error('sessionId missing');
    }
    return meta;
  } catch (err) {
    // Which of the folders beside it is the session's is known only from the file
    if (unreadable.note(filePath, err, path.dirname(filePath))) return null;
    console.error(`Skipping Cowork session ${filePath}: ${err.message}`);
    return null;
  }
}

/**
 * The title and first attached folder in Cowork metadata, null where absent.
 * The transcript cannot say either: Cowork runs in a VM.
 */
function coworkDetails(meta) {
  const folder = Array.isArray(meta.userSelectedFolders) ? meta.userSelectedFolders[0] : null;
  return {
    title: typeof meta.title === 'string' ? meta.title : null,
    folder: typeof folder === 'string' ? folder : null
  };
}

module.exports = { listSessionFiles, listTranscripts, getActiveSessions };
