const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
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

describe('subagent metric merging', () => {
  let tmpDir;
  let sessionsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-merge-'));
    loadTestConfig();

    sessionsDir = createFixture(tmpDir, {
      parentLines: [
        makeUserEntry('build the feature', { sessionId: 'sess-merge-1' }),
        makeAssistantEntry('claude-opus-4-6', 5000, 2000, { sessionId: 'sess-merge-1' }),
        makeAssistantEntry('claude-opus-4-6', 3000, 1000, { sessionId: 'sess-merge-1' })
      ],
      subagents: [
        [
          makeAssistantEntry('claude-sonnet-4-6', 2000, 800, { sessionId: 'sess-merge-1' }),
          makeAssistantEntry('claude-sonnet-4-6', 1500, 600, { sessionId: 'sess-merge-1' })
        ],
        [
          makeAssistantEntry('claude-haiku-4-5-20251001', 500, 200, { sessionId: 'sess-merge-1' })
        ]
      ]
    });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('merges subagent tokensByModel into parent session', async () => {
    const project = { sessionsDir, encodedPath: 'test', name: 'test', path: tmpDir };
    // Clear cache to get fresh parse
    scanner.sessionCache.clear();
    const sessions = await scanner.getProjectSessions(project, {});

    // Should be 1 session (subagents merged in, not separate)
    assert.equal(sessions.length, 1, `expected 1 session, got ${sessions.length}`);

    const s = sessions[0];
    const byModel = s.metrics.tokensByModel;

    // Parent had opus: 5000+3000 input, 2000+1000 output
    assert.ok(byModel['claude-opus-4-6'], 'should have opus in tokensByModel');
    assert.equal(byModel['claude-opus-4-6'].input, 8000);
    assert.equal(byModel['claude-opus-4-6'].output, 3000);

    // Subagent 1 had sonnet: 2000+1500 input, 800+600 output
    assert.ok(byModel['claude-sonnet-4-6'], 'should have sonnet in tokensByModel');
    assert.equal(byModel['claude-sonnet-4-6'].input, 3500);
    assert.equal(byModel['claude-sonnet-4-6'].output, 1400);

    // Subagent 2 had haiku: 500 input, 200 output
    assert.ok(byModel['claude-haiku-4-5-20251001'], 'should have haiku in tokensByModel');
    assert.equal(byModel['claude-haiku-4-5-20251001'].input, 500);
    assert.equal(byModel['claude-haiku-4-5-20251001'].output, 200);
  });

  it('includes subagent tokens in session totals', async () => {
    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test2', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];

    // Total input: 8000 (opus) + 3500 (sonnet) + 500 (haiku) = 12000
    assert.equal(s.metrics.totalInputTokens, 12000);
    // Total output: 3000 (opus) + 1400 (sonnet) + 200 (haiku) = 4600
    assert.equal(s.metrics.totalOutputTokens, 4600);
  });

  it('lists all models including subagent models', async () => {
    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test3', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];

    assert.ok(s.models.includes('claude-opus-4-6'));
    assert.ok(s.models.includes('claude-sonnet-4-6'));
    assert.ok(s.models.includes('claude-haiku-4-5-20251001'));
  });

  it('sets subagentCount to the number of merged subagents', async () => {
    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test-subcount', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];

    assert.equal(s.subagentCount, 2, 'fixture has 2 subagents');
  });

  it('does not set subagentCount on sessions with no subagents', async () => {
    const noSubTmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-nosub-'));
    const noSubSessionsDir = createFixture(noSubTmpDir, {
      parentLines: [
        makeUserEntry('solo session', { sessionId: 'sess-nosub' }),
        makeAssistantEntry('claude-opus-4-6', 1000, 500, { sessionId: 'sess-nosub' })
      ]
    });

    scanner.sessionCache.clear();
    const project = { sessionsDir: noSubSessionsDir, encodedPath: 'test-nosub', name: 'test', path: noSubTmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];

    assert.equal(s.subagentCount, undefined, 'no subagents means subagentCount is not set');

    fs.rmSync(noSubTmpDir, { recursive: true, force: true });
  });

  it('tracks subagent count per model in subagentCountByModel', async () => {
    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test-subcountmodel', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];
    const counts = s.metrics.subagentCountByModel;

    // Subagent 1 used sonnet, subagent 2 used haiku
    assert.equal(counts['claude-sonnet-4-6'], 1);
    assert.equal(counts['claude-haiku-4-5-20251001'], 1);
    // Opus was parent-only
    assert.equal(counts['claude-opus-4-6'], undefined);
  });

  it('tracks subagent token contributions in subagentTokensByModel', async () => {
    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test-subtokens', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];
    const sub = s.metrics.subagentTokensByModel;

    // Opus was only used by the parent — should not appear in subagentTokensByModel
    assert.equal(sub['claude-opus-4-6'], undefined, 'opus is parent-only');

    // Sonnet subagent: 2000+1500 input, 800+600 output
    assert.ok(sub['claude-sonnet-4-6'], 'sonnet should be in subagentTokensByModel');
    assert.equal(sub['claude-sonnet-4-6'].input, 3500);
    assert.equal(sub['claude-sonnet-4-6'].output, 1400);

    // Haiku subagent: 500 input, 200 output
    assert.ok(sub['claude-haiku-4-5-20251001'], 'haiku should be in subagentTokensByModel');
    assert.equal(sub['claude-haiku-4-5-20251001'].input, 500);
    assert.equal(sub['claude-haiku-4-5-20251001'].output, 200);
  });
});

describe('primaryModel selection', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-primary-'));
    loadTestConfig();
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('picks the model with the most total tokens, not first-seen', async () => {
    // Opus appears first but sonnet has more tokens
    const sessionsDir = createFixture(tmpDir, {
      parentLines: [
        makeUserEntry('test', { sessionId: 'sess-primary-1' }),
        makeAssistantEntry('claude-opus-4-6', 100, 50, { sessionId: 'sess-primary-1' })
      ],
      subagents: [
        [
          makeAssistantEntry('claude-sonnet-4-6', 5000, 3000, { sessionId: 'sess-primary-1' }),
          makeAssistantEntry('claude-sonnet-4-6', 5000, 3000, { sessionId: 'sess-primary-1' })
        ]
      ]
    });

    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test-primary', name: 'test', path: tmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    const s = sessions[0];

    // Sonnet has 10000+6000 = 16000 total tokens vs opus 100+50 = 150
    assert.equal(s.primaryModel, 'claude-sonnet-4-6',
      `expected sonnet as primary (most tokens), got ${s.primaryModel}`);
  });

  it('falls back to first model when no token data', async () => {
    const subTmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'mc-test-primary2-'));
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const sessionsDir = path.join(subTmpDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    // Minimal entry with model but no usage
    const entry = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-25T10:00:00Z',
      sessionId: 'sess-primary-2',
      message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'hi' }] }
    });
    fs.writeFileSync(path.join(sessionsDir, `${uuid}.jsonl`), entry + '\n');

    scanner.sessionCache.clear();
    const project = { sessionsDir, encodedPath: 'test-primary2', name: 'test', path: subTmpDir };
    const sessions = await scanner.getProjectSessions(project, {});
    assert.equal(sessions[0].primaryModel, 'claude-opus-4-6');

    fs.rmSync(subTmpDir, { recursive: true, force: true });
  });
});

describe('dedupeBySessionId', () => {
  it('keeps only the latest entry per sessionId', () => {
    const sessions = [
      { sessionId: 'sess-a', lastTimestamp: 1000, data: 'old' },
      { sessionId: 'sess-a', lastTimestamp: 2000, data: 'new' }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].lastTimestamp, 2000);
    assert.equal(deduped[0].data, 'new');
  });

  it('leaves distinct sessionIds untouched', () => {
    const sessions = [
      { sessionId: 'sess-a', lastTimestamp: 1000 },
      { sessionId: 'sess-b', lastTimestamp: 1500 },
      { sessionId: 'sess-c', lastTimestamp: 2000 }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions);
    assert.equal(deduped.length, 3);
    assert.ok(deduped.find(s => s.sessionId === 'sess-a'));
    assert.ok(deduped.find(s => s.sessionId === 'sess-b'));
    assert.ok(deduped.find(s => s.sessionId === 'sess-c'));
  });

  it('preserves sessions without a sessionId (pass through)', () => {
    const sessions = [
      { data: 'no-id-1' },
      { sessionId: 'sess-a', lastTimestamp: 1000 },
      { data: 'no-id-2' }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions);
    assert.equal(deduped.length, 3);
    assert.ok(deduped.find(s => !s.sessionId && s.data === 'no-id-1'));
    assert.ok(deduped.find(s => !s.sessionId && s.data === 'no-id-2'));
    assert.ok(deduped.find(s => s.sessionId === 'sess-a'));
  });

  it('uses latest lastTimestamp when comparing duplicates', () => {
    const sessions = [
      { sessionId: 'sess-x', lastTimestamp: 3000, label: 'third' },
      { sessionId: 'sess-x', lastTimestamp: 1000, label: 'first' },
      { sessionId: 'sess-x', lastTimestamp: 2000, label: 'second' }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].lastTimestamp, 3000);
    assert.equal(deduped[0].label, 'third');
  });

  it('treats undefined lastTimestamp as 0 when comparing', () => {
    const sessions = [
      { sessionId: 'sess-y', lastTimestamp: undefined, label: 'undefined' },
      { sessionId: 'sess-y', lastTimestamp: 100, label: 'has-timestamp' }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].lastTimestamp, 100);
    assert.equal(deduped[0].label, 'has-timestamp');
  });

  it('reports nothing when every sessionId is unique', () => {
    const { duplicates } = scanner.dedupeBySessionId([
      { sessionId: 'sess-a', machine: 'alpha', lastTimestamp: 1000 },
      { sessionId: 'sess-b', machine: 'beta', lastTimestamp: 1000 }
    ]);
    assert.deepEqual(duplicates, []);
  });

  it('credits the local machine when a copy ties on every timestamp', () => {
    // A mirrored transcript copy: same ids, same content-derived timestamps.
    const sessions = [
      { sessionId: 'sess-a', machine: 'alpha-copy', lastTimestamp: 1000, modified: 500 },
      { sessionId: 'sess-a', machine: 'zeta-live', lastTimestamp: 1000, modified: 500 }
    ];

    const { sessions: deduped, duplicates } = scanner.dedupeBySessionId(sessions, { localMachine: 'zeta-live' });
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].machine, 'zeta-live');
    assert.deepEqual(duplicates, [{ sessionId: 'sess-a', machine: 'alpha-copy', shadowedBy: 'zeta-live' }]);
  });

  it('credits the machine with the newest session when neither source is local', () => {
    const sessions = [
      { sessionId: 'shared', machine: 'alpha-copy', lastTimestamp: 1000 },
      { sessionId: 'shared', machine: 'zeta-live', lastTimestamp: 1000 },
      { sessionId: 'later', machine: 'zeta-live', lastTimestamp: 9000 }
    ];

    const { sessions: deduped } = scanner.dedupeBySessionId(sessions, { localMachine: 'some-third-box' });
    assert.equal(deduped.find(s => s.sessionId === 'shared').machine, 'zeta-live');
  });

  it('applies source precedence to every shared session, not per-session timestamps', () => {
    // alpha-copy holds a stale copy whose individual rows can look newer;
    // precedence is decided once per source, so zeta-live takes them all.
    const sessions = [
      { sessionId: 'a', machine: 'alpha-copy', lastTimestamp: 5000 },
      { sessionId: 'a', machine: 'zeta-live', lastTimestamp: 4000 },
      { sessionId: 'b', machine: 'alpha-copy', lastTimestamp: 3000 },
      { sessionId: 'b', machine: 'zeta-live', lastTimestamp: 3000 }
    ];

    const { sessions: deduped, duplicates } = scanner.dedupeBySessionId(sessions, { localMachine: 'zeta-live' });
    assert.deepEqual(deduped.map(s => s.machine), ['zeta-live', 'zeta-live']);
    assert.equal(duplicates.length, 2);
  });

  it('resolves deterministically when no machine is local and all timestamps tie', () => {
    const sessions = [
      { sessionId: 'sess-a', machine: 'zeta', lastTimestamp: 1000, modified: 1 },
      { sessionId: 'sess-a', machine: 'alpha', lastTimestamp: 1000, modified: 1 }
    ];

    const forward = scanner.dedupeBySessionId(sessions, { localMachine: null });
    const reversed = scanner.dedupeBySessionId([...sessions].reverse(), { localMachine: null });
    assert.equal(forward.sessions[0].machine, 'alpha');
    assert.equal(reversed.sessions[0].machine, 'alpha');
  });

  it('does not report same-machine duplicates as a mirror problem', () => {
    const { duplicates } = scanner.dedupeBySessionId([
      { sessionId: 'sess-a', machine: 'alpha', lastTimestamp: 1000 },
      { sessionId: 'sess-a', machine: 'alpha', lastTimestamp: 2000 }
    ]);
    assert.deepEqual(duplicates, []);
  });
});

describe('aggregateSessions with subagent data', () => {
  it('aggregates tokensByModel across sessions including subagent models', () => {
    const sessions = [
      {
        metrics: {
          totalInputTokens: 5000,
          totalOutputTokens: 2000,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
          totalCost: 0.10,
          totalDurationMs: 60000,
          turnCount: 5,
          toolCallCount: 3,
          messageCount: 10,
          tokensByModel: {
            'claude-opus-4-6': { input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.06 },
            'claude-sonnet-4-6': { input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.04 }
          }
        },
        subagentCount: 3,
        timeSaved: { timeSavedMs: 120000 }
      },
      {
        metrics: {
          totalInputTokens: 1000,
          totalOutputTokens: 500,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
          totalCost: 0.02,
          totalDurationMs: 30000,
          turnCount: 2,
          toolCallCount: 1,
          messageCount: 4,
          tokensByModel: {
            'claude-haiku-4-5-20251001': { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0.02 }
          }
        },
        timeSaved: { timeSavedMs: 60000 }
      }
    ];

    const agg = scanner.aggregateSessions(sessions);
    assert.ok(agg.tokensByModel['claude-opus-4-6']);
    assert.ok(agg.tokensByModel['claude-sonnet-4-6']);
    assert.ok(agg.tokensByModel['claude-haiku-4-5-20251001']);
    assert.equal(agg.tokensByModel['claude-sonnet-4-6'].input, 2000);
    assert.equal(agg.tokensByModel['claude-haiku-4-5-20251001'].output, 500);
  });

  it('sums subagentCount into totalSubagentCount', () => {
    const sessions = [
      {
        metrics: {
          totalInputTokens: 100, totalOutputTokens: 50,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.01, totalDurationMs: 1000,
          turnCount: 1, toolCallCount: 0, messageCount: 1,
          tokensByModel: {}
        },
        subagentCount: 3,
        timeSaved: { timeSavedMs: 5000 }
      },
      {
        metrics: {
          totalInputTokens: 200, totalOutputTokens: 100,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.02, totalDurationMs: 2000,
          turnCount: 2, toolCallCount: 1, messageCount: 2,
          tokensByModel: {}
        },
        subagentCount: 1,
        timeSaved: { timeSavedMs: 10000 }
      },
      {
        metrics: {
          totalInputTokens: 50, totalOutputTokens: 25,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.005, totalDurationMs: 500,
          turnCount: 1, toolCallCount: 0, messageCount: 1,
          tokensByModel: {}
        },
        timeSaved: { timeSavedMs: 2000 }
      }
    ];

    const agg = scanner.aggregateSessions(sessions);
    assert.equal(agg.totalSubagentCount, 4, '3 + 1 + 0 = 4 total subagents');
  });

  it('aggregates subagentCountByModel across sessions', () => {
    const sessions = [
      {
        metrics: {
          totalInputTokens: 100, totalOutputTokens: 50,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.01, totalDurationMs: 1000,
          turnCount: 1, toolCallCount: 0, messageCount: 1,
          tokensByModel: {},
          subagentTokensByModel: {},
          subagentCountByModel: { 'claude-sonnet-4-6': 2, 'claude-haiku-4-5-20251001': 1 }
        },
        subagentCount: 3,
        timeSaved: { timeSavedMs: 5000 }
      },
      {
        metrics: {
          totalInputTokens: 200, totalOutputTokens: 100,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.02, totalDurationMs: 2000,
          turnCount: 2, toolCallCount: 1, messageCount: 2,
          tokensByModel: {},
          subagentTokensByModel: {},
          subagentCountByModel: { 'claude-sonnet-4-6': 1 }
        },
        subagentCount: 1,
        timeSaved: { timeSavedMs: 10000 }
      }
    ];

    const agg = scanner.aggregateSessions(sessions);
    assert.equal(agg.subagentCountByModel['claude-sonnet-4-6'], 3);
    assert.equal(agg.subagentCountByModel['claude-haiku-4-5-20251001'], 1);
  });

  it('aggregates subagentTokensByModel across sessions', () => {
    const sessions = [
      {
        metrics: {
          totalInputTokens: 5000, totalOutputTokens: 2000,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.10, totalDurationMs: 60000,
          turnCount: 5, toolCallCount: 3, messageCount: 10,
          tokensByModel: {
            'claude-opus-4-6': { input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.06 },
            'claude-sonnet-4-6': { input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.04 }
          },
          subagentTokensByModel: {
            'claude-sonnet-4-6': { input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.04 }
          }
        },
        subagentCount: 1,
        timeSaved: { timeSavedMs: 120000 }
      },
      {
        metrics: {
          totalInputTokens: 1000, totalOutputTokens: 500,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.02, totalDurationMs: 30000,
          turnCount: 2, toolCallCount: 1, messageCount: 4,
          tokensByModel: {
            'claude-sonnet-4-6': { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
            'claude-haiku-4-5-20251001': { input: 500, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.01 }
          },
          subagentTokensByModel: {
            'claude-haiku-4-5-20251001': { input: 500, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.01 }
          }
        },
        subagentCount: 1,
        timeSaved: { timeSavedMs: 60000 }
      }
    ];

    const agg = scanner.aggregateSessions(sessions);
    assert.ok(agg.subagentTokensByModel['claude-sonnet-4-6']);
    assert.equal(agg.subagentTokensByModel['claude-sonnet-4-6'].input, 2000);
    assert.ok(agg.subagentTokensByModel['claude-haiku-4-5-20251001']);
    assert.equal(agg.subagentTokensByModel['claude-haiku-4-5-20251001'].input, 500);
    // Opus had no subagent contribution
    assert.equal(agg.subagentTokensByModel['claude-opus-4-6'], undefined);
  });

  it('returns totalSubagentCount of 0 when no sessions have subagents', () => {
    const sessions = [
      {
        metrics: {
          totalInputTokens: 100, totalOutputTokens: 50,
          totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
          totalCost: 0.01, totalDurationMs: 1000,
          turnCount: 1, toolCallCount: 0, messageCount: 1,
          tokensByModel: {}
        },
        timeSaved: { timeSavedMs: 5000 }
      }
    ];

    const agg = scanner.aggregateSessions(sessions);
    assert.equal(agg.totalSubagentCount, 0);
  });
});

describe('discoverSessions across sources', () => {
  function makeSource(machine, encoded, cwd, sessionId) {
    const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), `mc-src-${machine}-`));
    const dir = path.join(projectsDir, encoded);
    fs.mkdirSync(dir);
    const line = JSON.stringify({ type: 'user', sessionId, cwd, timestamp: '2026-03-25T10:00:00Z', message: { content: 'hello there this is a short project note' } });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), line + '\n' + makeAssistantEntry('claude-sonnet-4-6', 10, 5, { sessionId }) + '\n');
    return { machine, projectsDir };
  }

  it('tags sessions with machine and projectKey and merges the same project across machines', async () => {
    loadTestConfig();
    scanner.sessionCache.clear();
    const a = makeSource('linux-box', '-home-u-workspace-app', '/home/u/workspace/app', 'sess-a');
    const b = makeSource('mac-box', '-Users-u-workspace-app', '/Users/u/workspace/app', 'sess-b');
    const sessions = await scanner.discoverSessions([a, b], new Map());
    assert.equal(sessions.length, 2);
    const byId = Object.fromEntries(sessions.map(s => [s.sessionId, s]));
    assert.equal(byId['sess-a'].machine, 'linux-box');
    assert.equal(byId['sess-b'].machine, 'mac-box');
    assert.equal(byId['sess-a'].projectKey, 'workspace/app');
    assert.equal(byId['sess-b'].projectKey, 'workspace/app');
    assert.equal(byId['sess-a'].projectName, 'app');
  });

  it('keeps the same sessionId from two sources as two cache entries', async () => {
    loadTestConfig();
    scanner.sessionCache.clear();
    const a = makeSource('m1', '-home-u-p', '/home/u/p', 'dup');
    const b = makeSource('m2', '-home-u-p', '/home/u/p', 'dup');
    await scanner.discoverSessions([a, b], new Map());
    assert.equal(scanner.sessionCache.size, 2);
  });

  it('uses the source machine history index for summaries', async () => {
    loadTestConfig();
    scanner.sessionCache.clear();
    const a = makeSource('m1', '-home-u-p', '/home/u/p', 'hist');
    const idx = new Map([['m1', { hist: { display: 'A much longer summary from history that wins', timestamp: 1, project: '' } }]]);
    const [s] = await scanner.discoverSessions([a], idx);
    assert.equal(s.summary, 'A much longer summary from history that wins');
  });

  it('applies projectKey (temp) to sessions outside home', async () => {
    loadTestConfig();
    scanner.sessionCache.clear();
    const a = makeSource('m1', '-tmp-x', '/tmp/x', 'tmp1');
    const [s] = await scanner.discoverSessions([a], new Map());
    assert.equal(s.projectKey, '(temp)');
    assert.equal(s.projectName, '(temp)');
  });

  describe('what the cache holds after a scan', () => {
    const transcriptOf = (source, encoded, sessionId) => path.join(source.projectsDir, encoded, `${sessionId}.jsonl`);
    const cachedIds = () => scanner.cachedSessions().map(s => s.sessionId).sort();

    function appendUsage(filePath, inputTokens, outputTokens, sessionId) {
      const later = new Date(fs.statSync(filePath).mtimeMs + 10_000);
      fs.appendFileSync(filePath, makeAssistantEntry('claude-sonnet-4-6', inputTokens, outputTokens, { sessionId }) + '\n');
      fs.utimesSync(filePath, later, later);
    }

    beforeEach(() => {
      loadTestConfig();
      scanner.sessionCache.clear();
    });

    it('holds one entry for a transcript that changed', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'grows');
      await scanner.discoverSessions([a], new Map());
      const before = scanner.cachedSessions();
      assert.equal(before.length, 1);
      assert.equal(before[0].metrics.totalInputTokens, 10);

      appendUsage(transcriptOf(a, '-home-u-p', 'grows'), 100, 50, 'grows');
      await scanner.discoverSessions([a], new Map());

      const after = scanner.cachedSessions();
      assert.equal(after.length, before.length);
      assert.equal(after[0].metrics.totalInputTokens, 110);
      assert.equal(after[0].metrics.totalOutputTokens, 55);
    });

    it('holds one entry for a session whose subagent transcript changed', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'parent');
      const subagentsDir = path.join(a.projectsDir, '-home-u-p', 'parent', 'subagents');
      fs.mkdirSync(subagentsDir, { recursive: true });
      const subagentPath = path.join(subagentsDir, 'agent-1.jsonl');
      fs.writeFileSync(subagentPath, makeAssistantEntry('claude-haiku-4-5', 1, 2, { sessionId: 'parent' }) + '\n');
      await scanner.discoverSessions([a], new Map());

      appendUsage(subagentPath, 100, 50, 'parent');
      await scanner.discoverSessions([a], new Map());

      const cached = scanner.cachedSessions();
      assert.equal(cached.length, 1);
      assert.equal(cached[0].metrics.totalInputTokens, 111);
    });

    it('forgets a deleted transcript', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'kept');
      const b = makeSource('m2', '-home-u-p', '/home/u/p', 'deleted');
      await scanner.discoverSessions([a, b], new Map());
      assert.deepEqual(cachedIds(), ['deleted', 'kept']);

      fs.rmSync(transcriptOf(b, '-home-u-p', 'deleted'));
      await scanner.discoverSessions([a, b], new Map());

      assert.deepEqual(cachedIds(), ['kept']);
    });

    it('forgets a source that is gone', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'here');
      const b = makeSource('m2', '-home-u-p', '/home/u/p', 'gone');
      await scanner.discoverSessions([a, b], new Map());
      assert.equal(scanner.cachedSessions().length, 2);

      await scanner.discoverSessions([a], new Map());

      assert.deepEqual(scanner.cachedSessions().map(s => s.machine), ['m1']);
    });

    it('keeps unchanged transcripts without parsing them again', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'same');
      const [first] = await scanner.discoverSessions([a], new Map());
      const [second] = await scanner.discoverSessions([a], new Map());
      assert.equal(second, first);
      assert.deepEqual(scanner.cachedSessions(), [first]);
    });

    it('removes nothing when a single project is read on its own', async () => {
      const a = makeSource('m1', '-home-u-p', '/home/u/p', 'scanned');
      const b = makeSource('m2', '-home-u-q', '/home/u/q', 'read-alone');
      await scanner.discoverSessions([a], new Map());

      await scanner.getProjectSessions(
        { machine: 'm2', projectsDir: b.projectsDir, encodedPath: '-home-u-q', sessionsDir: path.join(b.projectsDir, '-home-u-q') }, {});

      assert.deepEqual(cachedIds(), ['read-alone', 'scanned']);
    });
  });
});

describe('discoverCoworkSessions', () => {
  // Cowork layout: <account>/<org>/local_<id>-….json beside <org>/<id>/.claude/projects/session/<uuid>.jsonl
  const META_ID = 'local_2215a08d-67b9-4a51-98e8-d105e5908cd0';
  const TRANSCRIPT_ID = 'd700fd90-c9d8-4b94-84c2-2860e8022c1f';
  let coworkDir, orgDir;

  function writeTranscript() {
    const sessionDir = path.join(orgDir, '2215a08d', '.claude', 'projects', 'session');
    fs.mkdirSync(sessionDir, { recursive: true });
    const lines = [
      makeUserEntry('Draft the quarterly report from the attached folder', { sessionId: TRANSCRIPT_ID }),
      makeAssistantEntry('claude-sonnet-5', 10, 20, { sessionId: TRANSCRIPT_ID })
    ];
    fs.writeFileSync(path.join(sessionDir, `${TRANSCRIPT_ID}.jsonl`), lines.join('\n') + '\n');
  }

  function writeMeta(meta) {
    const body = typeof meta === 'string' ? meta : JSON.stringify({ sessionId: META_ID, cliSessionId: TRANSCRIPT_ID, ...meta });
    fs.writeFileSync(path.join(orgDir, `${META_ID}.json`), body);
  }

  const source = (machine = null) => ({ kind: 'cowork', machine, projectsDir: coworkDir });

  beforeEach(() => {
    coworkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-cowork-'));
    orgDir = path.join(coworkDir, 'account-1', 'org-1');
    fs.mkdirSync(orgDir, { recursive: true });
  });

  afterEach(() => fs.rmSync(coworkDir, { recursive: true, force: true }));

  it('tags the session and takes its name and project from the metadata', async () => {
    writeTranscript();
    writeMeta({ title: 'Quarterly report', userSelectedFolders: ['/Users/joe/workspace/jwp23/reports'] });
    const sessions = await scanner.discoverSessions([source()], new Map());
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.source, 'cowork');
    assert.equal(s.sessionId, TRANSCRIPT_ID);
    assert.equal(s.sessionName, 'Quarterly report');
    assert.equal(s.cwd, '/Users/joe/workspace/jwp23/reports');
    assert.equal(s.projectKey, 'workspace/jwp23/reports');
    assert.equal(s.projectName, 'reports');
    assert.equal(s.machine, null);
    assert.equal(s.metrics.totalOutputTokens, 20);
  });

  it('carries the source machine name', async () => {
    writeTranscript();
    writeMeta({ title: 'Named machine', userSelectedFolders: [] });
    const [s] = await scanner.discoverSessions([source('oryxp-9')], new Map());
    assert.equal(s.machine, 'oryxp-9');
  });

  it('stays cached across scans until its metadata is gone', async () => {
    scanner.sessionCache.clear();
    writeTranscript();
    writeMeta({ title: 'Kept', userSelectedFolders: [] });
    const [first] = await scanner.discoverSessions([source()], new Map());
    const [second] = await scanner.discoverSessions([source()], new Map());
    assert.equal(second, first);
    assert.deepEqual(scanner.cachedSessions(), [first]);

    fs.rmSync(path.join(orgDir, `${META_ID}.json`));
    await scanner.discoverSessions([source()], new Map());
    assert.deepEqual(scanner.cachedSessions(), []);
  });

  it('files a session with no attached folder under (cowork)', async () => {
    writeTranscript();
    writeMeta({ title: 'Scratch', userSelectedFolders: [] });
    const [s] = await scanner.discoverSessions([source()], new Map());
    assert.equal(s.cwd, null);
    assert.equal(s.projectKey, '(cowork)');
    assert.equal(s.projectName, '(cowork)');
  });

  it('skips a session whose metadata is unreadable and logs once', async () => {
    writeTranscript();
    writeMeta('{not json');
    const errors = [];
    const original = console.error;
    console.error = (msg) => errors.push(msg);
    try {
      const sessions = await scanner.discoverSessions([source()], new Map());
      assert.equal(sessions.length, 0);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /Skipping Cowork session/);
    } finally {
      console.error = original;
    }
  });

  it('yields nothing when the metadata names a transcript folder that does not exist', async () => {
    writeMeta({ title: 'Gone', userSelectedFolders: [] });
    const sessions = await scanner.discoverSessions([source()], new Map());
    assert.equal(sessions.length, 0);
  });

  it('yields nothing when the Cowork directory is missing', async () => {
    const missing = { kind: 'cowork', machine: null, projectsDir: path.join(coworkDir, 'nope') };
    const sessions = await scanner.discoverSessions([missing], new Map());
    assert.equal(sessions.length, 0);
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
