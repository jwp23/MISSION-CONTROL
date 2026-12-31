const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pricing = require('./pricing');
const { compareWithClaudeCode, verdict } = require('./reconcile');

let claudeDir;
before(() => {
  claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-'));
  pricing.init({ historyPath: path.join(claudeDir, 'pricing-history.json') });
});
after(() => {
  fs.rmSync(claudeDir, { recursive: true, force: true });
  pricing._resetForTesting();
});

/** A session transcript holding one message of the given size, and Claude Code's record of it. */
function project(cwd, sessionId, { transcript, recorded, startedAt }) {
  const dir = path.join(claudeDir, 'projects', cwd.replaceAll(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), JSON.stringify({
    type: 'assistant', sessionId, requestId: 'r',
    message: { id: `msg-${sessionId}`, model: 'claude-sonnet-5', usage: { input_tokens: transcript } }
  }) + '\n');
  return [cwd, {
    lastSessionId: sessionId,
    lastStartTime: startedAt,
    lastModelUsage: { 'claude-sonnet-5': { inputTokens: recorded }, 'claude-haiku-5-5': { inputTokens: 5 } }
  }];
}

describe('compareWithClaudeCode', () => {
  it('pairs each recorded session with our count, newest first, over models both have', async () => {
    const projects = Object.fromEntries([
      project('/w/old.app', 's-old', { transcript: 200, recorded: 100, startedAt: 1 }),
      project('/w/new', 's-new', { transcript: 90, recorded: 100, startedAt: 2 }),
      ['/w/gone', { lastSessionId: 'missing', lastModelUsage: {} }],
      ['/w/never-run', {}],
    ]);

    const rows = await compareWithClaudeCode({ claudeDir, projects });

    assert.deepEqual(rows, [
      { sessionId: 's-new', ours: 90, theirs: 100 },
      { sessionId: 's-old', ours: 200, theirs: 100 },
    ]);
  });

  it('reads only the folders of the recorded projects', async () => {
    const [cwd, record] = project('/w/recorded', 's-recorded', { transcript: 100, recorded: 100, startedAt: 1 });
    // Listing this folder fails
    const other = path.join(claudeDir, 'projects', '-w-other');
    fs.mkdirSync(other, { recursive: true });
    fs.symlinkSync(path.join(claudeDir, 'nowhere'), path.join(other, 'dangling.jsonl'));

    const rows = await compareWithClaudeCode({ claudeDir, projects: { [cwd]: record } });

    assert.deepEqual(rows.map((r) => r.sessionId), ['s-recorded']);
  });

  it('leaves out a session whose transcript is in another project\'s folder', async () => {
    const [cwd, record] = project('/w/holder', 's-held', { transcript: 100, recorded: 100, startedAt: 1 });

    const rows = await compareWithClaudeCode({ claudeDir, projects: { [cwd]: record, '/w/visitor': record } });

    assert.equal(rows.length, 1);
  });
});

describe('a session that two recorded projects hold', () => {
  it('is compared in each, by the transcript in its own folder', async () => {
    const projects = Object.fromEntries([
      project('/w/original', 's-both', { transcript: 100, recorded: 100, startedAt: 1 }),
      project('/w/copy', 's-both', { transcript: 300, recorded: 200, startedAt: 2 })
    ]);

    assert.deepEqual(await compareWithClaudeCode({ claudeDir, projects }), [
      { sessionId: 's-both', ours: 300, theirs: 200 },
      { sessionId: 's-both', ours: 100, theirs: 100 }
    ]);
  });
});

describe('verdict', () => {
  const rows = (...ratios) => ratios.map((r, i) => ({ sessionId: `s${i}`, ours: r * 100, theirs: 100 }));

  it('passes when the typical session agrees, despite one outlier', () => {
    assert.equal(verdict(rows(0.9, 1, 4)).ok, true);
  });

  it('fails when the typical session is counted high', () => {
    assert.deepEqual(verdict(rows(2, 1.8, 0.9)), { ok: false, median: 1.8, sessions: 3 });
  });

  it('fails when the typical session is counted far too low', () => {
    assert.equal(verdict(rows(0.1, 0.2, 1)).ok, false);
  });

  it('judges only the ten newest sessions', () => {
    const recent = Array(10).fill(2);
    const older = Array(30).fill(1);
    assert.equal(verdict(rows(...recent, ...older)).ok, false);
  });

  it('has nothing to judge without sessions', () => {
    assert.deepEqual(verdict([]), { ok: true, median: null, sessions: 0 });
  });
});
