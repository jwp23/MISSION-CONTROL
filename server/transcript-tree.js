/** Test support: transcripts in a temp folder, laid out as the sources are. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pricing = require('./pricing');

const SONNET = 'claude-sonnet-5';
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-4-5';
const LOCAL = 'desk';

// Times are given in minutes, for transcript lines and modification times alike
const minutes = (n) => Date.UTC(2026, 0, 1) + n * 60_000;
const iso = (n) => (n === null ? undefined : new Date(minutes(n)).toISOString());

// --- Transcript lines ---

function user(sessionId, at, text = `Please look into item ${sessionId} at minute ${at}`) {
  return { type: 'user', sessionId: sessionId ?? undefined, cwd: '/home/joe/work/app', timestamp: iso(at), message: { content: text } };
}

function reply(id, at, { output = 100, model = SONNET, tools = 0, usage = {} } = {}) {
  return {
    type: 'assistant', timestamp: iso(at), requestId: id ? `req-${id}` : undefined,
    message: {
      id: id ?? undefined, model,
      usage: usage && { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 1000, ...usage },
      content: Array.from({ length: tools }, (_, i) => ({ type: 'tool_use', id: `${id}-tool-${i}`, name: 'Read' }))
    }
  };
}

// --- The tree ---

let base = null;

/** A path beside the tree, for other files of the test. */
const beside = (name) => path.join(base, name);

/** Start an empty tree, with a price history of its own. */
function createTree() {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-tree-'));
  fs.mkdirSync(beside('sources'));
  pricing.init({ historyPath: beside('pricing-history.json') });
}

function removeTree() {
  fs.rmSync(base, { recursive: true, force: true });
  pricing._resetForTesting();
}

const machineDir = (machine) => path.join(beside('sources'), machine);
const projectsDir = (machine) => path.join(machineDir(machine), 'projects');
const mainPath = (machine, project, name) => path.join(projectsDir(machine), project, `${name}.jsonl`);
const subagentPath = (main, name) => path.join(main.replace(/\.jsonl$/, ''), 'subagents', `${name}.jsonl`);

function write(filePath, lines, mtime = 0) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  fs.utimesSync(filePath, minutes(mtime) / 1000, minutes(mtime) / 1000);
  return filePath;
}

/** Write a main transcript on a machine, by default the local one, and return its path. */
function session(name, lines, { machine = LOCAL, project = '-work-app', mtime = 0 } = {}) {
  return write(mainPath(machine, project, name), lines, mtime);
}

function subagent(main, name, lines, mtime = 0) {
  return write(subagentPath(main, name), lines, mtime);
}

function coworkMeta(id, meta) {
  const file = path.join(machineDir('cowork'), 'account', 'org', `local_${id}-meta.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ sessionId: `local_${id}-rest`, ...meta }));
}

function coworkSession(id, meta, lines) {
  coworkMeta(id, meta);
  return write(path.join(machineDir('cowork'), 'account', 'org', id, '.claude', 'projects', 'session', `${id}-run.jsonl`), lines);
}

/** The sources in the order sources.js gives them. */
function sourcesOnDisk({ localMachine = LOCAL } = {}) {
  const machines = fs.readdirSync(beside('sources')).filter((name) => name !== 'cowork').sort((a, b) => a.localeCompare(b));
  const sources = machines.map((machine) => ({ machine, projectsDir: projectsDir(machine) }));
  const coworkDir = machineDir('cowork');
  if (fs.existsSync(coworkDir)) sources.push({ kind: 'cowork', machine: localMachine, projectsDir: coworkDir });
  return sources;
}

module.exports = {
  SONNET, OPUS, HAIKU, LOCAL, minutes, user, reply, beside, createTree, removeTree, machineDir, mainPath, subagentPath,
  write, session, subagent, coworkMeta, coworkSession, sourcesOnDisk
};
