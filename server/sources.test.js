const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveSources } = require('./sources');
const { trackUnreadable } = require('./unreadable-paths');

let homeDir, claudeDir, configPath, warnings, log;

function writeConfig(text) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, text);
}

function makeMirror(machines) {
  const mirror = path.join(homeDir, 'mirror');
  for (const m of machines) {
    fs.mkdirSync(path.join(mirror, m, 'claude-code', 'projects'), { recursive: true });
  }
  return mirror;
}

function opts() {
  return { configPath, homeDir, claudeDir, coworkDir: path.join(homeDir, 'cowork-absent'), log };
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-home-'));
  claudeDir = path.join(homeDir, '.claude');
  configPath = path.join(homeDir, '.config', 'agent-downlink', 'config.toml');
  warnings = [];
  log = (msg) => warnings.push(msg);
});

afterEach(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const localOnly = () => ({
  sources: [{ machine: null, projectsDir: path.join(claudeDir, 'projects') }],
  localMachine: null
});

describe('resolveSources', () => {
  it('returns the local source silently when no downlink config exists', () => {
    assert.deepEqual(resolveSources(opts()), localOnly());
    assert.deepEqual(warnings, []);
  });

  it('returns one source per mirrored machine, sorted, plus the local machine name', () => {
    const mirror = makeMirror(['oryxp-9', 'ciroos-1']);
    fs.mkdirSync(path.join(mirror, 'not-a-machine', 'other-tool'), { recursive: true });
    writeConfig(`machine = 'oryxp-9'\nmirror = '${mirror}'\ntools = ['claude-code']\n`);
    assert.deepEqual(resolveSources(opts()), {
      sources: [
        { machine: 'ciroos-1', projectsDir: path.join(mirror, 'ciroos-1', 'claude-code', 'projects') },
        { machine: 'oryxp-9', projectsDir: path.join(mirror, 'oryxp-9', 'claude-code', 'projects') }
      ],
      localMachine: 'oryxp-9'
    });
    assert.deepEqual(warnings, []);
  });

  const failures = [
    ['malformed TOML', () => writeConfig('machine = [unterminated\n')],
    ['non-string machine', () => writeConfig(`machine = 7\nmirror = '${path.join(homeDir, 'mirror')}'\n`)],
    ['non-string mirror', () => writeConfig(`machine = 'x'\nmirror = ['a']\n`)],
    ['missing mirror key', () => writeConfig(`machine = 'x'\n`)],
    ['mirror outside home', () => writeConfig(`machine = 'x'\nmirror = '/etc'\n`)],
    ['mirror traversal outside home', () => writeConfig(`machine = 'x'\nmirror = '${path.join(homeDir, '..')}'\n`)],
    ['missing mirror directory', () => writeConfig(`machine = 'x'\nmirror = '${path.join(homeDir, 'nope')}'\n`)],
    ['mirror with no machine folders', () => { const m = makeMirror([]); fs.mkdirSync(m, { recursive: true }); writeConfig(`machine = 'x'\nmirror = '${m}'\n`); }]
  ];

  for (const [name, setup] of failures) {
    it(`falls back to local with exactly one warning on ${name}`, () => {
      setup();
      assert.deepEqual(resolveSources(opts()), localOnly());
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^\[sources\] agent-downlink mirror unavailable, using /);
    });
  }
});

describe('cowork source', () => {
  it('is appended after the local source when the Cowork directory exists', () => {
    const coworkDir = path.join(homeDir, 'cowork');
    fs.mkdirSync(coworkDir, { recursive: true });
    assert.deepEqual(resolveSources({ ...opts(), coworkDir }), {
      sources: [
        { machine: null, projectsDir: path.join(claudeDir, 'projects') },
        { kind: 'cowork', machine: null, projectsDir: coworkDir }
      ],
      localMachine: null
    });
    assert.deepEqual(warnings, []);
  });

  it('carries the downlink machine name when a mirror is in use', () => {
    const mirror = makeMirror(['oryxp-9']);
    writeConfig(`machine = 'oryxp-9'\nmirror = '${mirror}'\n`);
    const coworkDir = path.join(homeDir, 'cowork');
    fs.mkdirSync(coworkDir, { recursive: true });
    const { sources } = resolveSources({ ...opts(), coworkDir });
    assert.deepEqual(sources.at(-1), { kind: 'cowork', machine: 'oryxp-9', projectsDir: coworkDir });
  });

  it('is still appended when the downlink config is broken', () => {
    writeConfig('machine = [unterminated\n');
    const coworkDir = path.join(homeDir, 'cowork');
    fs.mkdirSync(coworkDir, { recursive: true });
    const { sources, localMachine } = resolveSources({ ...opts(), coworkDir });
    assert.equal(localMachine, null);
    assert.deepEqual(sources.at(-1), { kind: 'cowork', machine: null, projectsDir: coworkDir });
    assert.equal(warnings.length, 1);
  });

  it('adds nothing when the Cowork directory does not exist', () => {
    assert.deepEqual(resolveSources(opts()), localOnly());
  });
});

describe('sources that cannot be read', () => {
  const KNOWN = { localMachine: 'desk' }; // what the index says when its sessions are from the mirror
  let mirror, coworkDir, unreadable, unlock;

  const inMirror = (machine) => ({ machine, projectsDir: path.join(mirror, machine, 'claude-code', 'projects') });
  const local = () => ({ machine: null, projectsDir: path.join(claudeDir, 'projects') });
  const cowork = (machine) => ({ kind: 'cowork', machine, projectsDir: coworkDir });
  const everyMachine = () => ({ sources: [inMirror('desk'), inMirror('laptop'), cowork('desk')], localMachine: 'desk' });
  const mirrorKept = () => ({ sources: [cowork('desk')], localMachine: 'desk', mirrorOutOfReach: true });
  const localInstead = () => ({ sources: [local(), cowork(null)], localMachine: null });

  beforeEach(() => {
    mirror = makeMirror(['desk', 'laptop']);
    writeConfig(`machine = 'desk'\nmirror = '${mirror}'\n`);
    coworkDir = path.join(homeDir, 'Claude', 'cowork');
    fs.mkdirSync(coworkDir, { recursive: true });
    mock.method(console, 'error', () => {});
    unreadable = trackUnreadable();
    unlock = [];
  });

  afterEach(() => {
    mock.restoreAll();
    for (const undo of unlock) undo();
  });

  const resolve = (knownMirror) => resolveSources({ ...opts(), coworkDir, unreadable, knownMirror });

  /** Lock a path and resolve the sources. */
  function resolveWithout(locked, { mode = 0, knownMirror = KNOWN } = {}) {
    const { mode: usual } = fs.statSync(locked);
    fs.chmodSync(locked, mode);
    unlock.push(() => fs.chmodSync(locked, usual));
    const resolved = resolve(knownMirror);
    assert.deepEqual(unreadable.paths(), [locked]);
    assert.deepEqual(warnings, []);
    assert.equal(console.error.mock.callCount(), 1);
    return resolved;
  }

  it('keep a machine whose folder may not be entered', () => {
    assert.deepEqual(resolveWithout(path.join(mirror, 'laptop')), everyMachine());
  });

  it('keep every machine when the mirror can be listed and not entered', () => {
    assert.deepEqual(resolveWithout(mirror, { mode: 0o600 }), everyMachine());
  });

  // The local folder holds the sessions of one machine, under another name than the mirror gives it
  const outOfReach = { mirror: () => mirror, config: () => configPath, 'folder of the config': () => path.dirname(configPath) };
  for (const [what, find] of Object.entries(outOfReach)) {
    it(`do not fall back to the local folder when the ${what} may not be read and the index has sessions of the mirror`, () => {
      assert.deepEqual(resolveWithout(find()), mirrorKept());
    });

    it(`fall back to the local folder when the ${what} may not be read and the index has none of the mirror`, () => {
      assert.deepEqual(resolveWithout(find(), { knownMirror: null }), localInstead());
    });
  }

  it('fall back to the local folder when no machine can be entered and the index has none of the mirror', () => {
    assert.deepEqual(resolveWithout(mirror, { mode: 0o600, knownMirror: null }), localInstead());
  });

  it('keep the Cowork folder when it may not be looked at', () => {
    assert.deepEqual(resolveWithout(path.dirname(coworkDir)), everyMachine());
  });

  /** Have a function of fs fail for one path with an I/O error. */
  function breakDisk(name, broken) {
    const original = fs[name];
    mock.method(fs, name, (file, ...rest) => {
      if (file === broken) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO', syscall: 'read', path: file });
      return original(file, ...rest);
    });
  }

  for (const [what, find] of [['machine', () => inMirror('laptop').projectsDir], ['Cowork folder', () => coworkDir]]) {
    it(`keep a ${what} that a disk error hides, for the scan to fail on`, () => {
      breakDisk('statSync', find());
      assert.deepEqual(resolve(KNOWN), everyMachine());
    });
  }

  for (const [what, name, find] of [['mirror', 'readdirSync', () => mirror], ['config', 'readFileSync', () => configPath]]) {
    it(`do not replace the sessions of the mirror when a disk error hides the ${what}`, () => {
      breakDisk(name, find());
      assert.deepEqual(resolve(KNOWN), mirrorKept());
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^\[sources\] agent-downlink mirror unavailable, keeping its sessions: EIO/);
    });
  }

  it('leave out a machine whose folder is a link to itself', () => {
    const { projectsDir } = inMirror('laptop');
    fs.rmdirSync(projectsDir);
    fs.symlinkSync(projectsDir, projectsDir);
    assert.deepEqual(resolve(KNOWN).sources, [inMirror('desk'), cowork('desk')]);
  });
});
