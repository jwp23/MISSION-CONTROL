const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSessionFile } = require('./parser');
const scanner = require('./scanner');

/**
 * Claude Code writes one transcript line per content block, each repeating the
 * whole message's usage. These tests use that shape.
 */
let tmpDir;
before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-')); });
after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

function line(id, output, block, { timestamp = '2026-01-01T00:00:00Z', model = 'claude-sonnet-5' } = {}) {
  return JSON.stringify({
    type: 'assistant', timestamp, requestId: id && `req-${id}`,
    message: { id, model, usage: { input_tokens: 10, output_tokens: output }, content: [block] }
  });
}
const text = { type: 'text' };
const tool = (id) => ({ type: 'tool_use', id, name: 'Read' });

/** Write one session and its subagents, then read it back the way the dashboard does. */
function writeSession(name, sessionId, parentLines, subagentLines = []) {
  const sessionsDir = path.join(tmpDir, name);
  const subDir = path.join(sessionsDir, sessionId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const user = JSON.stringify({ type: 'user', sessionId, message: { content: 'count this session once' } });
  fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), [user, ...parentLines].join('\n'));
  subagentLines.forEach((lines, i) => fs.writeFileSync(path.join(subDir, `agent-${i}.jsonl`), lines.join('\n')));
  return { sessionsDir, projectsDir: tmpDir };
}

describe('one API message written as several transcript lines', () => {
  let m;
  before(async () => {
    const file = path.join(tmpDir, 'blocks.jsonl');
    fs.writeFileSync(file, [
      line('a', 1, text),
      line('a', 1, tool('t1')),
      line('a', 90, tool('t2')),
      line('a', 90, tool('t2')),
      line('b', 5, text),
    ].join('\n'));
    m = (await parseSessionFile(file)).metrics;
  });

  it('counts usage once, taking the last line', () => {
    assert.equal(m.totalInputTokens, 20);
    assert.equal(m.totalOutputTokens, 95);
    assert.equal(m.tokensByModel['claude-sonnet-5'].output, 95);
  });

  it('counts one turn and one message per API message', () => {
    assert.equal(m.turnCount, 2);
    assert.equal(m.messageCount, 2);
  });

  it('counts each tool call once', () => {
    assert.equal(m.toolCallCount, 2);
  });
});

describe('a message repeated in a subagent transcript', () => {
  it('is counted once, for the parent', async () => {
    const project = writeSession('forked', 's-fork',
      [line('p', 100, tool('t1'))],
      [[line('p', 100, tool('t1')), line('own', 7, text)]]);

    const [s] = await scanner.getProjectSessions(project, {});

    assert.equal(s.metrics.totalOutputTokens, 107);
    assert.equal(s.metrics.turnCount, 2);
    assert.equal(s.metrics.toolCallCount, 1);
    assert.equal(s.metrics.subagentTokensByModel['claude-sonnet-5'].output, 7);
  });
});

describe('a message copied into a resumed session', () => {
  let original;
  let resumed;
  before(async () => {
    const copied = line('old', 100, tool('t1'));
    [original] = await scanner.getProjectSessions(writeSession('first', 's-1', [copied]), {});
    [resumed] = await scanner.getProjectSessions(writeSession('second', 's-2',
      [copied, line('new', 7, text, { timestamp: '2026-01-02T00:00:00Z' })]), {});
  });

  it('is counted once, for the session that ended first', () => {
    for (const order of [[original, resumed], [resumed, original]]) {
      const { sessions } = scanner.dedupeBySessionId(order);
      const byId = new Map(sessions.map(s => [s.sessionId, s.metrics]));
      assert.equal(byId.get('s-1').totalOutputTokens, 100);
      assert.equal(byId.get('s-2').totalOutputTokens, 7);
      assert.equal(byId.get('s-2').turnCount, 1);
      assert.equal(byId.get('s-2').toolCallCount, 0);
    }
  });

  it('leaves the cached sessions unchanged', () => {
    scanner.dedupeBySessionId([original, resumed]);
    assert.equal(resumed.metrics.totalOutputTokens, 107);
  });
});

describe('a real session, against the totals Claude Code recorded for it', () => {
  // lastModelUsage from ~/.claude.json for the session in fixtures/real-session
  const recorded = {
    'claude-opus-5-5': { input: 37, output: 19341, cacheRead: 1187985, cacheWrite: 97766 },
    'claude-sonnet-5-5': { input: 457, output: 217480, cacheRead: 58116162, cacheWrite: 744336 },
  };

  it('matches to the token', async () => {
    const sessionsDir = path.join(__dirname, 'fixtures', 'real-session');
    const [s] = await scanner.getProjectSessions({ sessionsDir, projectsDir: path.dirname(sessionsDir) }, {});
    for (const [model, expected] of Object.entries(recorded)) {
      const { cost, ...tokens } = s.metrics.tokensByModel[model];
      assert.deepEqual(tokens, expected, model);
    }
  });
});
