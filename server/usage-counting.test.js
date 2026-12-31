const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sessionDetail } = require('./index-queries');
const { refreshIndex } = require('./index-refresh');
const { openIndex } = require('./session-index');
const { SONNET, beside, createTree, removeTree, session, sourcesOnDisk, subagent } = require('./transcript-tree');

/**
 * Claude Code writes one transcript line per content block, each repeating the
 * whole message's usage. These tests use that shape.
 */
let index;
beforeEach(() => {
  createTree();
  index = openIndex({ path: ':memory:', codeFingerprint: 'test' });
});
afterEach(() => {
  index.close();
  removeTree();
});

function line(id, output, block, timestamp = '2026-01-01T00:00:00Z') {
  return {
    type: 'assistant', timestamp, requestId: `req-${id}`,
    message: { id, model: SONNET, usage: { input_tokens: 10, output_tokens: output }, content: [block] }
  };
}
const text = { type: 'text' };
const tool = (id) => ({ type: 'tool_use', id, name: 'Read' });
const user = (sessionId) => ({ type: 'user', sessionId, message: { content: 'count this session once' } });

/** The metrics of a session, read the way the dashboard does. */
async function metricsOf(sessionId, sources = sourcesOnDisk()) {
  await refreshIndex(index, { sources });
  return sessionDetail(index.db, sessionId, { multiplier: 1 }).metrics;
}

describe('one API message written as several transcript lines', () => {
  let m;
  beforeEach(async () => {
    session('blocks', [
      { ...line('a', 1, text), sessionId: 'blocks' },
      line('a', 1, tool('t1')),
      line('a', 90, tool('t2')),
      line('a', 90, tool('t2')),
      line('b', 5, text),
    ]);
    m = await metricsOf('blocks');
  });

  it('counts usage once, taking the last line', () => {
    assert.equal(m.totalInputTokens, 20);
    assert.equal(m.totalOutputTokens, 95);
    assert.equal(m.tokensByModel[SONNET].output, 95);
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
    const main = session('s-fork', [user('s-fork'), line('p', 100, tool('t1'))]);
    subagent(main, 'agent-0', [line('p', 100, tool('t1')), line('own', 7, text)]);

    const m = await metricsOf('s-fork');

    assert.equal(m.totalOutputTokens, 107);
    assert.equal(m.turnCount, 2);
    assert.equal(m.toolCallCount, 1);
    assert.equal(m.subagentTokensByModel[SONNET].output, 7);
  });
});

describe('a message copied into a resumed session', () => {
  const copied = line('old', 100, tool('t1'));
  const writeOriginal = () => session('s-1', [user('s-1'), copied]);
  const writeResumed = () => session('s-2', [user('s-2'), copied, line('new', 7, text, '2026-01-02T00:00:00Z')]);

  it('is counted once, for the session that ended first', async () => {
    for (const order of [[writeOriginal, writeResumed], [writeResumed, writeOriginal]]) {
      fs.rmSync(beside('sources'), { recursive: true });
      for (const writeSession of order) {
        writeSession();
        await refreshIndex(index, { sources: sourcesOnDisk() });
      }
      assert.equal((await metricsOf('s-1')).totalOutputTokens, 100);
      const resumed = await metricsOf('s-2');
      assert.equal(resumed.totalOutputTokens, 7);
      assert.equal(resumed.turnCount, 1);
      assert.equal(resumed.toolCallCount, 0);
    }
  });

  it('is still known of the resumed session, which counts it once the original is gone', async () => {
    const original = writeOriginal();
    writeResumed();
    assert.equal((await metricsOf('s-2')).totalOutputTokens, 7);

    fs.rmSync(original);

    assert.equal((await metricsOf('s-2')).totalOutputTokens, 107);
  });
});

describe('a real session, against the totals Claude Code recorded for it', () => {
  // lastModelUsage from ~/.claude.json for the session in fixtures/real-session
  const recorded = {
    'claude-opus-5-5': { input: 37, output: 19341, cacheRead: 1187985, cacheWrite: 97766 },
    'claude-sonnet-5-5': { input: 457, output: 217480, cacheRead: 58116162, cacheWrite: 744336 },
  };

  it('matches to the token', async () => {
    const m = await metricsOf('00000000-0000-4000-8000-000000000001',
      [{ machine: null, projectsDir: path.join(__dirname, 'fixtures'), folders: ['real-session'] }]);

    for (const [model, expected] of Object.entries(recorded)) {
      const { cost, ...tokens } = m.tokensByModel[model];
      assert.deepEqual(tokens, expected, model);
    }
  });
});
