const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pricing = require('./pricing');
const { calculateMessageCost } = require('./cost');

describe('date-aware message cost', () => {
  let dir;
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-'));
    const seedPath = path.join(dir, 'seed.json');
    fs.writeFileSync(seedPath, JSON.stringify({ entries: [
      { effectiveFrom: '2025-01-01', prices: { 'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } } },
      { effectiveFrom: '2026-09-01', prices: {
        'claude-sonnet-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
          above100k: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
      } },
    ]}));
    pricing.init({ historyPath: path.join(dir, 'history.json'), seedPath });
    pricing._setConfigForTest({});
  });
  it('prices a message at the rate in force on its date', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    assert.equal(calculateMessageCost(usage, 'claude-sonnet-5', Date.parse('2026-08-01')), 2);
    assert.equal(calculateMessageCost(usage, 'claude-sonnet-5', Date.parse('2026-10-01')), 3);
  });
  it('omitted timestamp uses latest prices', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    assert.equal(calculateMessageCost(usage, 'claude-sonnet-5'), 3);
  });

  describe('prompts over 100k tokens', () => {
    const cost = (usage) => calculateMessageCost(usage, 'claude-haiku-5-5');
    const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

    it('bills a 100,000-token prompt at the base rates', () => {
      close(cost({ input_tokens: 100_000, output_tokens: 1000 }), 0.01 + 0.0005);
    });

    it('bills every token of a longer prompt at the tier rates', () => {
      close(cost({ input_tokens: 100_001, output_tokens: 1000 }), 0.0500005 + 0.0025);
    });

    it('counts cache reads and writes toward the prompt length', () => {
      const usage = { input_tokens: 1000, output_tokens: 0,
        cache_read_input_tokens: 60_000,
        cache_creation_input_tokens: 50_000,
        cache_creation: { ephemeral_1h_input_tokens: 10_000 } };
      // 1k × 0.5 + 60k × 0.05 + 40k × 0.625 + 10k × (2 × 0.5), per million
      close(cost(usage), 0.0385);
    });
  });

  describe('cache writes by TTL', () => {
    const at = Date.parse('2026-08-01');

    it('bills one-hour cache writes at twice the base input rate', () => {
      const usage = { input_tokens: 0, output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 0,
          ephemeral_1h_input_tokens: 1_000_000 } };
      assert.equal(calculateMessageCost(usage, 'claude-sonnet-5', at), 4);
    });

    it('splits a mixed write between the two rates', () => {
      const usage = { input_tokens: 0, output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 600_000,
          ephemeral_1h_input_tokens: 400_000 } };
      // 0.6M × 2.5 + 0.4M × 4
      assert.equal(calculateMessageCost(usage, 'claude-sonnet-5', at), 3.1);
    });

    it('prices a usage block without the breakdown at the five-minute rate', () => {
      const usage = { input_tokens: 0, output_tokens: 0,
        cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000 };
      assert.equal(calculateMessageCost(usage, 'claude-sonnet-5', at), 2.5);
    });

    it('reproduces the cost Claude Code recorded for a Cowork session', () => {
      const usage = { input_tokens: 2, output_tokens: 1571,
        cache_read_input_tokens: 43779,
        cache_creation_input_tokens: 78071,
        cache_creation: { ephemeral_5m_input_tokens: 0,
          ephemeral_1h_input_tokens: 78071 } };
      const cost = calculateMessageCost(usage, 'claude-sonnet-5', at);
      assert.ok(Math.abs(cost - 0.3367538) < 1e-7, `got ${cost}`);
    });
  });
});

describe('message cost with only the shipped seed as history', () => {
  it('prices Claude Haiku 5.5 at its own rates on both sides of 100k tokens, without a warning', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-seed-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    pricing.init({ historyPath: path.join(dir, 'history.json') });
    pricing._setConfigForTest({});
    const warn = t.mock.method(console, 'warn', () => {});
    const close = (usage, expected) => {
      const actual = calculateMessageCost(usage, 'claude-haiku-5-5', Date.parse('2026-12-31'));
      assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
    };

    // 10k × 0.1 + 20k × 0.01 + 30k × 0.125 + 1k × 0.5, per million
    close({ input_tokens: 10_000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 30_000, output_tokens: 1000 }, 0.00545);
    // 10k × 0.5 + 60k × 0.05 + 40k × 0.625 + 1k × 2.5, per million
    close({ input_tokens: 10_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 40_000, output_tokens: 1000 }, 0.0355);
    assert.deepEqual(warn.mock.calls.map((c) => c.arguments), []);
  });
});
