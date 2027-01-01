const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse } = require('smol-toml');
const config = require('./config');
const { DEAD_END_CODES, resolveWithin } = require('./paths');
const { trackUnreadable } = require('./unreadable-paths');

const DOWNLINK_CONFIG = path.join(os.homedir(), '.config', 'agent-downlink', 'config.toml');

// Claude Desktop keeps Cowork transcripts here, outside ~/.claude (macOS only)
const COWORK_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions');

function localSource(claudeDir) {
  return { machine: null, projectsDir: path.join(claudeDir, 'projects') };
}

/**
 * Read the two agent-downlink settings we need. Returns null when downlink
 * is not installed; throws when the config is present but unusable.
 */
function readDownlinkConfig(configPath, homeDir) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = parse(text);
  if (typeof parsed.mirror !== 'string' || typeof parsed.machine !== 'string') {
    throw new TypeError('mirror and machine must be strings');
  }
  // The mirror path is read from another tool's config; keep it inside home
  const mirror = resolveWithin(homeDir, parsed.mirror);
  if (!mirror) throw new Error(`mirror ${parsed.mirror} is outside ${homeDir}`);
  return { mirror, machine: parsed.machine };
}

/** Whether an error says that there is nothing at a path, rather than that it could not be read. */
const isAbsence = (err) => err.code === 'ENOENT' || DEAD_END_CODES.has(err.code);

/**
 * Whether a folder is there. One that cannot be looked at counts as there, so
 * that its source stays in the list and what is known of it is kept: the scan
 * passes over it for lack of permission, and fails on any other error.
 */
function isPresent(dir, unreadable) {
  try {
    return fs.statSync(dir, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    return unreadable.note(dir, err) || !isAbsence(err);
  }
}

/**
 * One source per mirror/<machine>/claude-code/projects directory.
 */
function mirrorSources(mirror, unreadable) {
  const sources = [];
  for (const entry of fs.readdirSync(mirror, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const projectsDir = path.join(mirror, entry.name, 'claude-code', 'projects');
    if (isPresent(projectsDir, unreadable)) sources.push({ machine: entry.name, projectsDir });
  }
  if (sources.length === 0) throw new Error(`mirror ${mirror} has no machine folders`);
  return sources.sort((a, b) => a.machine.localeCompare(b.machine));
}

/**
 * One Cowork source for this machine when the Claude Desktop directory
 * exists. Cowork sessions ran here, so they carry the local machine name.
 */
function coworkSource(coworkDir, machine, unreadable) {
  if (!isPresent(coworkDir, unreadable)) return [];
  return [{ kind: 'cowork', machine, projectsDir: coworkDir }];
}

/**
 * Claude Code sources: every machine in the agent-downlink mirror, or on
 * any failure the local Claude directory only. When the mirror or its config
 * cannot be read and the index has sessions of a mirror, there are none, and
 * `mirrorOutOfReach` says to keep those sessions: the local directory has only
 * this machine's, which would replace them.
 */
function claudeCodeSources({ configPath, homeDir, claudeDir, log, unreadable, knownMirror }) {
  const local = { sources: [localSource(claudeDir)], localMachine: null };
  let downlink = null;
  try {
    downlink = readDownlinkConfig(configPath, homeDir);
    if (!downlink) return local;
    const sources = mirrorSources(downlink.mirror, unreadable);
    // Without a machine that can be entered or one that is known, the mirror has nothing to show
    if (!knownMirror && sources.every(({ projectsDir }) => unreadable.hides(projectsDir))) return local;
    return { sources, localMachine: downlink.machine };
  } catch (err) {
    const isDenied = unreadable.note(err.path ?? configPath, err);
    const isKept = knownMirror && (isDenied || (err.syscall && !isAbsence(err)));
    const instead = isKept ? 'keeping its sessions' : `using ${claudeDir}`;
    if (!isDenied) log(`[sources] agent-downlink mirror unavailable, ${instead}: ${err.message}`);
    if (!isKept) return local;
    return { sources: [], localMachine: downlink?.machine ?? knownMirror.localMachine, mirrorOutOfReach: true };
  }
}

/**
 * Resolve where session transcripts are read from: Claude Code sources
 * first, then this machine's Cowork directory when it exists. Paths that may
 * not be read are noted in `opts.unreadable`. `opts.knownMirror` is what
 * knownMirror in index-refresh.js says of the index.
 */
function resolveSources(opts = {}) {
  const configPath = opts.configPath || DOWNLINK_CONFIG;
  const homeDir = opts.homeDir || os.homedir();
  const claudeDir = opts.claudeDir || config.get().claudeDir;
  const coworkDir = opts.coworkDir || COWORK_DIR;
  const log = opts.log || console.warn;
  const unreadable = opts.unreadable || trackUnreadable();
  const knownMirror = opts.knownMirror ?? null;
  const resolved = claudeCodeSources({ configPath, homeDir, claudeDir, log, unreadable, knownMirror });
  resolved.sources.push(...coworkSource(coworkDir, resolved.localMachine, unreadable));
  return resolved;
}

module.exports = { resolveSources };
