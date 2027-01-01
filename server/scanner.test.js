const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const scanner = require('./scanner');
const config = require('./config');

// --- Test Fixtures ---

// Fixtures live under a fake Claude dir so the scanner's path containment
// (sessionsDir must stay within {claudeDir}/projects) accepts them.
const fakeClaudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-claude-'));
const fixtureRoot = path.join(fakeClaudeDir, 'projects');
fs.mkdirSync(fixtureRoot);
after(() => fs.rmSync(fakeClaudeDir, { recursive: true, force: true }));

function loadTestConfig() {
  config.load();
  config.get().claudeDir = fakeClaudeDir;
}

function makeAssistantEntry(model, inputTokens, outputTokens, opts = {}) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: opts.timestamp || '2026-03-25T10:00:00Z',
    sessionId: opts.sessionId || 'test-session-1',
    message: {
      model,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: opts.cacheRead || 0,
        cache_creation_input_tokens: opts.cacheWrite || 0
      },
      content: opts.content || [{ type: 'text', text: 'Hello' }]
    }
  });
}

function makeUserEntry(text, opts = {}) {
  return JSON.stringify({
    type: 'user',
    timestamp: opts.timestamp || '2026-03-25T09:59:00Z',
    sessionId: opts.sessionId || 'test-session-1',
    message: { content: text }
  });
}

/**
 * Create a temp directory mimicking Claude Code's on-disk session layout:
 *   sessionsDir/
 *     {uuid}.jsonl                     <- parent session
 *     {uuid}/subagents/agent-xxx.jsonl <- subagent sessions
 */
function createFixture(tmpDir, { parentLines, subagents = [] }) {
  const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const sessionsDir = path.join(tmpDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  // Write parent JSONL
  const parentPath = path.join(sessionsDir, `${uuid}.jsonl`);
  fs.writeFileSync(parentPath, parentLines.join('\n') + '\n');

  // Write subagent JSONLs
  if (subagents.length > 0) {
    const subagentsDir = path.join(sessionsDir, uuid, 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    for (const [i, lines] of subagents.entries()) {
      const agentFile = path.join(subagentsDir, `agent-a${String(i).padStart(16, '0')}.jsonl`);
      fs.writeFileSync(agentFile, lines.join('\n') + '\n');
    }
  }

  return sessionsDir;
}

// --- Tests ---

describe('listSessionFiles', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-'));
    // Ensure config is loaded so parser/cost don't blow up
    loadTestConfig();
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers top-level .jsonl files', () => {
    const sessionsDir = createFixture(tmpDir, {
      parentLines: [
        makeUserEntry('hello'),
        makeAssistantEntry('claude-opus-4-6', 1000, 500)
      ]
    });

    const files = scanner.listSessionFiles(sessionsDir);
    assert.ok(files.length >= 1, 'should find at least the parent session file');
    assert.ok(files[0].filePath.endsWith('.jsonl'));
  });

  it('discovers subagent .jsonl files alongside parent', () => {
    const subTmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-sub-'));
    const sessionsDir = createFixture(subTmpDir, {
      parentLines: [
        makeUserEntry('hello'),
        makeAssistantEntry('claude-opus-4-6', 1000, 500)
      ],
      subagents: [
        [
          makeAssistantEntry('claude-sonnet-4-6', 800, 300)
        ],
        [
          makeAssistantEntry('claude-haiku-4-5-20251001', 200, 100)
        ]
      ]
    });

    const files = scanner.listSessionFiles(sessionsDir);
    const subagentFiles = files.filter(f => f.parentSessionId);
    assert.ok(subagentFiles.length === 2, `expected 2 subagent files, got ${subagentFiles.length}`);
    // All subagent files should reference the parent session ID
    const parentId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    for (const sf of subagentFiles) {
      assert.equal(sf.parentSessionId, parentId);
    }

    fs.rmSync(subTmpDir, { recursive: true, force: true });
  });
});

describe('path traversal containment', () => {
  let outsideDir;

  before(() => {
    loadTestConfig();
    // A real session file OUTSIDE the allowed base — rejection must be
    // observable, not just an empty directory.
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-outside-'));
    fs.writeFileSync(
      path.join(outsideDir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
      makeUserEntry('secret') + '\n' + makeAssistantEntry('claude-opus-4-6', 1000, 500) + '\n'
    );
  });

  after(() => {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('rejects a sessionsDir that escapes the projects dir via ../ segments', () => {
    // Mimics an encodedPath like '../../tmp/mc-outside-x' joined onto the base
    const traversal = path.join(fixtureRoot, path.relative(fixtureRoot, outsideDir));
    const files = scanner.listSessionFiles(traversal);
    assert.deepEqual(files, [], 'traversal path escaping the base must yield no files');
  });

  it('rejects an absolute sessionsDir outside the projects dir', () => {
    const files = scanner.listSessionFiles(outsideDir);
    assert.deepEqual(files, [], 'absolute path outside the base must yield no files');
  });

  it('still accepts a sessionsDir inside the projects dir', () => {
    const tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-contained-'));
    const sessionsDir = createFixture(tmpDir, {
      parentLines: [
        makeUserEntry('hello'),
        makeAssistantEntry('claude-opus-4-6', 1000, 500)
      ]
    });

    const files = scanner.listSessionFiles(sessionsDir);
    assert.equal(files.length, 1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('listTranscripts', () => {
  let root;

  /** Write a file of `size` bytes and return its path */
  function writeFile(size, ...parts) {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(size));
    return file;
  }

  const listed = (...sources) => scanner.listTranscripts(sources).sort((a, b) => a.path.localeCompare(b.path));

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-list-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('describes main and subagent transcripts, with the exact modification time', () => {
    const main = writeFile(100, '-work-app', 'a.jsonl');
    const agent = writeFile(200, '-work-app', 'a', 'subagents', 'agent-1.jsonl');
    fs.utimesSync(main, 1_700_000_000.0003, 1_700_000_000.0003);
    const common = { machine: 'desk', kind: 'claude', encodedPath: '-work-app', cowork: null };

    assert.deepEqual(listed({ machine: 'desk', projectsDir: root }), [
      { path: main, parentPath: null, mtimeMs: fs.statSync(main).mtimeMs, size: 100, ...common },
      { path: agent, parentPath: main, mtimeMs: fs.statSync(agent).mtimeMs, size: 200, ...common }
    ].sort((a, b) => a.path.localeCompare(b.path)));
  });

  it('leaves out tiny files, subagents without a main transcript and other files', () => {
    const main = writeFile(100, '-work-app', 'a.jsonl');
    writeFile(99, '-work-app', 'a', 'subagents', 'agent-1.jsonl');
    writeFile(99, '-work-app', 'b.jsonl');
    writeFile(100, '-work-app', 'b', 'subagents', 'agent-1.jsonl');
    writeFile(100, '-work-app', 'c', 'subagents', 'agent-1.jsonl');
    writeFile(100, '-work-app', 'notes.txt');
    writeFile(100, 'loose.jsonl');

    assert.deepEqual(listed({ machine: null, projectsDir: root }).map((t) => t.path), [main]);
  });

  // A transcript deleted while the folder is being listed looks the same
  it('leaves out links to nothing', () => {
    const main = writeFile(100, '-work-app', 'a.jsonl');
    const agent = writeFile(100, '-work-app', 'a', 'subagents', 'agent-1.jsonl');
    for (const beside of [main, agent]) fs.symlinkSync(path.join(root, 'nowhere'), path.join(path.dirname(beside), 'gone.jsonl'));

    assert.deepEqual(listed({ machine: null, projectsDir: root }).map((t) => t.path).sort(), [agent, main].sort());
  });

  describe('with entries that cannot be listed', () => {
    let errors;

    beforeEach(() => { errors = mock.method(console, 'error', () => {}); });
    afterEach(() => mock.restoreAll());

    const logged = () => errors.mock.calls.map((call) => call.arguments.join(' '));

    it('skips a file in place of a subagents folder, and logs it', () => {
      const main = writeFile(100, '-work-app', 'a.jsonl');
      const other = writeFile(100, '-work-app', 'b.jsonl');
      const file = writeFile(100, '-work-app', 'a', 'subagents');

      assert.deepEqual(listed({ machine: null, projectsDir: root }).map((t) => t.path), [main, other]);
      assert.equal(logged().length, 1);
      assert.ok(logged()[0].startsWith(`Skipping ${file}: ENOTDIR`), logged()[0]);
    });

    it('skips links that lead to themselves or have an impossible target, and logs each', () => {
      const main = writeFile(100, '-work-app', 'a.jsonl');
      const agent = writeFile(100, '-work-app', 'a', 'subagents', 'agent-1.jsonl');
      const expected = [];
      for (const beside of [main, agent]) {
        const [loop, tooLong] = ['loop', 'long'].map((name) => path.join(path.dirname(beside), `${name}.jsonl`));
        fs.symlinkSync(loop, loop);
        fs.symlinkSync('x'.repeat(300), tooLong);
        expected.push(`Skipping ${loop}: ELOOP`, `Skipping ${tooLong}: ENAMETOOLONG`);
      }

      assert.deepEqual(listed({ machine: null, projectsDir: root }).map((t) => t.path).sort(), [agent, main].sort());
      assert.deepEqual(logged().map((line) => line.replace(/(: E[A-Z]+): .*/, '$1')).sort(), expected.sort());
    });

    it('skips a file in place of the folder of a Cowork session, and logs it', () => {
      fs.writeFileSync(writeFile(0, 'account', 'org', 'local_aaaaaaaa.json'), JSON.stringify({ sessionId: 'local_aaaaaaaa-rest' }));
      const file = writeFile(100, 'account', 'org', 'aaaaaaaa', '.claude', 'projects', 'session');

      assert.deepEqual(listed({ kind: 'cowork', machine: 'desk', projectsDir: root }), []);
      assert.equal(logged().length, 1);
      assert.ok(logged()[0].startsWith(`Skipping ${file}: ENOTDIR`), logged()[0]);
    });

    it('fails when a file cannot be examined for another reason, rather than forget it', (t) => {
      writeFile(100, '-work-app', 'a.jsonl');
      t.mock.method(fs, 'statSync', () => { throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); });

      assert.throws(() => listed({ machine: null, projectsDir: root }), { code: 'EIO' });
      assert.deepEqual(logged(), []);
    });
  });

  it('lists only the named project folders of a source that names any', () => {
    const main = writeFile(100, '-work-app', 'a.jsonl');
    writeFile(100, '-work-app-old', 'b.jsonl');

    assert.deepEqual(listed({ machine: null, projectsDir: root, folders: ['-work-app', '-gone'] }).map((t) => t.path), [main]);
  });

  it('gives Cowork transcripts the title and first folder of their metadata', () => {
    const writeMeta = (id, meta) => {
      const file = writeFile(0, 'account', 'org', `local_${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ sessionId: `local_${id}-rest`, ...meta }));
    };
    const transcript = (id) => writeFile(100, 'account', 'org', id, '.claude', 'projects', 'session', 'run.jsonl');
    writeMeta('aaaaaaaa', { title: 'Tidy up', userSelectedFolders: ['/Users/joe/notes', '/Users/joe/more'] });
    writeMeta('bbbbbbbb', { title: 7, userSelectedFolders: 'none' });
    const paths = [transcript('aaaaaaaa'), transcript('bbbbbbbb')];

    const transcripts = listed({ kind: 'cowork', machine: 'desk', projectsDir: root });

    assert.deepEqual(transcripts.map(({ mtimeMs, ...rest }) => rest), paths.map((file, i) => ({
      path: file, parentPath: null, machine: 'desk', kind: 'cowork', encodedPath: null, size: 100,
      cowork: [{ title: 'Tidy up', folder: '/Users/joe/notes' }, { title: null, folder: null }][i]
    })));
  });

  it('lists nothing for a source that is gone', () => {
    const projectsDir = path.join(root, 'gone');
    assert.deepEqual(listed({ machine: 'desk', projectsDir }, { kind: 'cowork', machine: 'desk', projectsDir }), []);
  });
});
