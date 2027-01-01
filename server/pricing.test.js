const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeLitellm, appendIfChanged, resolvePricing, matchConfigPricing } = require('./pricing');

describe('normalizeLitellm', () => {
  it('converts anthropic claude entries to per-MTok and drops the rest', () => {
    const out = normalizeLitellm({
      'claude-opus-5': { litellm_provider: 'anthropic', input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5, cache_read_input_token_cost: 5e-7, cache_creation_input_token_cost: 6.25e-6 },
      'gpt-x': { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
      'claude-broken': { litellm_provider: 'anthropic' },
    });
    assert.deepEqual(Object.keys(out), ['claude-opus-5']);
    assert.deepEqual(out['claude-opus-5'], { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
  });

  it('keeps the rates for prompts over 100k tokens', () => {
    const out = normalizeLitellm({
      'claude-haiku-5-5': { litellm_provider: 'anthropic',
        input_cost_per_token: 1e-7, output_cost_per_token: 5e-7,
        cache_read_input_token_cost: 1e-8, cache_creation_input_token_cost: 1.25e-7,
        input_cost_per_token_above_100k_tokens: 5e-7, output_cost_per_token_above_100k_tokens: 2.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 5e-8, cache_creation_input_token_cost_above_100k_tokens: 6.25e-7 },
    });
    const tier = out['claude-haiku-5-5'].above100k;
    for (const [field, expected] of Object.entries({ input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 })) {
      assert.ok(Math.abs(tier[field] - expected) < 1e-12, `${field}: ${tier[field]} != ${expected}`);
    }
  });

  it('ignores a tier that lacks an output rate', () => {
    const out = normalizeLitellm({
      'claude-haiku-5-5': { litellm_provider: 'anthropic', input_cost_per_token: 1e-7, output_cost_per_token: 5e-7,
        input_cost_per_token_above_100k_tokens: 5e-7 },
    });
    assert.equal(out['claude-haiku-5-5'].above100k, undefined);
  });
});

describe('appendIfChanged', () => {
  it('appends first entry, skips identical, appends changed', () => {
    const h = { entries: [] };
    const snap = { 'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } };
    assert.equal(appendIfChanged(h, snap, '2026-08-13'), true);
    assert.equal(appendIfChanged(h, { ...snap }, '2026-08-14'), false);
    assert.equal(appendIfChanged(h, { 'claude-opus-5': { input: 6, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } }, '2026-08-15'), true);
    assert.equal(h.entries.length, 2);
  });
});

describe('resolvePricing', () => {
  const h = { entries: [
    { effectiveFrom: '2025-01-01', prices: { 'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } } },
    { effectiveFrom: '2026-09-01', prices: { 'claude-sonnet-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
  ]};
  it('resolves by date', () => {
    assert.equal(resolvePricing(h, 'claude-sonnet-5', Date.parse('2026-08-01')).input, 2);
    assert.equal(resolvePricing(h, 'claude-sonnet-5', Date.parse('2026-10-01')).input, 3);
  });
  it('null timestamp uses latest entry', () => {
    assert.equal(resolvePricing(h, 'claude-sonnet-5', null).input, 3);
  });
  it('prefix-matches dated model ids', () => {
    assert.equal(resolvePricing(h, 'claude-sonnet-5-20260601', Date.parse('2026-10-01')).input, 3);
  });
  it('prices a model used before its first snapshot at its earliest later rate, not a prefix', () => {
    const rate = (input) => ({ input, output: input, cacheRead: input, cacheWrite: input });
    const history = { entries: [
      { effectiveFrom: '2025-01-01', prices: { 'claude-fable-5': rate(10) } },
      { effectiveFrom: '2026-09-01', prices: { 'claude-fable-5': rate(10), 'claude-fable-5-2': rate(8) } },
      { effectiveFrom: '2026-10-01', prices: { 'claude-fable-5': rate(10), 'claude-fable-5-2': rate(7) } },
    ] };
    assert.equal(resolvePricing(history, 'claude-fable-5-2', Date.parse('2026-08-01')).input, 8);
    assert.equal(resolvePricing(history, 'claude-fable-5-2-20260901', Date.parse('2026-08-01')).input, 8);
  });
  describe('a listed name that ends part way through a number of the model id', () => {
    const rate = (input) => ({ input, output: input, cacheRead: input, cacheWrite: input });
    const history = { entries: [
      { effectiveFrom: '2026-01-01', prices: { 'claude-fable-5': rate(10), 'claude-opus-4-1': rate(15), 'claude-haiku-4-5': rate(1) } },
      { effectiveFrom: '2026-02-01', prices: { 'claude-fable-5': rate(10), 'claude-fable-5-2': rate(8), 'claude-haiku-4-5': rate(1) } },
    ] };
    const timestamps = [Date.parse('2026-01-15'), Date.parse('2026-02-15'), null];

    it('does not price a dated id of an older version', () => {
      for (const timestamp of timestamps) {
        assert.deepEqual(resolvePricing(history, 'claude-fable-5-20260601', timestamp), rate(10));
      }
    });

    it('does not price a version with more digits', () => {
      for (const timestamp of timestamps) assert.equal(resolvePricing(history, 'claude-opus-4-10', timestamp), null);
    });

    it('leaves dated ids at the rates of their own version', () => {
      for (const timestamp of timestamps) {
        assert.deepEqual(resolvePricing(history, 'claude-haiku-4-5-20251001', timestamp), rate(1));
        assert.deepEqual(resolvePricing(history, 'claude-opus-4-1-20250805', timestamp), rate(15));
        assert.deepEqual(resolvePricing(history, 'claude-fable-5-2-20261101', timestamp), rate(8));
      }
    });
  });
  describe('a model that the price source stops listing', () => {
    const rate = (input) => ({ input, output: input, cacheRead: input, cacheWrite: input });
    const history = (...prices) => ({ entries: prices.map((p, i) => ({ effectiveFrom: `2026-0${i + 1}-01`, prices: p })) });
    const inMonth = (month) => Date.parse(`2026-0${month}-15`);

    it('keeps the last rates listed for it', () => {
      const h = history({ 'claude-opus-4-1': rate(20) }, { 'claude-opus-4-1': rate(15) }, { 'claude-sonnet-5': rate(2) }, { 'claude-sonnet-5': rate(3) });
      for (const timestamp of [inMonth(3), inMonth(4), null]) {
        assert.deepEqual(resolvePricing(h, 'claude-opus-4-1', timestamp), rate(15));
        assert.deepEqual(resolvePricing(h, 'claude-opus-4-1-20250805', timestamp), rate(15));
      }
      assert.deepEqual(resolvePricing(h, 'claude-opus-4-1', inMonth(1)), rate(20));
    });

    it('does not take the rates of an older version that is still listed', () => {
      const h = history({ 'claude-fable-5': rate(10), 'claude-fable-5-2': rate(8) }, { 'claude-fable-5': rate(10) });
      assert.deepEqual(resolvePricing(h, 'claude-fable-5-2', inMonth(2)), rate(8));
      assert.deepEqual(resolvePricing(h, 'claude-fable-5-2-20261101', inMonth(2)), rate(8));
    });

    it('keeps them until it is listed again', () => {
      const h = history({ 'claude-opus-4-1': rate(15) }, {}, { 'claude-opus-4-1': rate(12) });
      assert.deepEqual(resolvePricing(h, 'claude-opus-4-1', inMonth(2)), rate(15));
      assert.deepEqual(resolvePricing(h, 'claude-opus-4-1', inMonth(3)), rate(12));
    });

    it('follows its undated name while only that is listed', () => {
      const dated = 'claude-haiku-4-5-20251001';
      const tiered = { ...rate(3), above100k: rate(6) };
      const h = history(
        { 'claude-haiku-4-5': rate(1), [dated]: rate(1) },
        { 'claude-haiku-4-5': rate(2) },
        { 'claude-haiku-4-5': rate(3) },
        { 'claude-haiku-4-5': tiered },
        {}
      );
      assert.deepEqual(resolvePricing(h, dated, inMonth(1)), rate(1));
      assert.deepEqual(resolvePricing(h, dated, inMonth(2)), rate(2));
      assert.deepEqual(resolvePricing(h, dated, inMonth(3)), tiered);
      assert.deepEqual(resolvePricing(h, dated, null), tiered);
    });

    it('takes the rates of its dated id over those of its undated name while both are listed', () => {
      const h = history({ 'claude-haiku-4-5': rate(2), 'claude-haiku-4-5-20251001': rate(1) });
      assert.deepEqual(resolvePricing(h, 'claude-haiku-4-5-20251001', null), rate(1));
    });

    it('does not take the over-100k tier of an older version with the same base rates', () => {
      const h = history({ 'claude-sonnet-5-5': rate(2) }, { 'claude-sonnet-5': { ...rate(2), above100k: rate(4) } });
      assert.deepEqual(resolvePricing(h, 'claude-sonnet-5-5', inMonth(1)), rate(2));
      assert.deepEqual(resolvePricing(h, 'claude-sonnet-5-5', inMonth(2)), rate(2));
    });
  });
  describe('snapshots recorded without the over-100k tier', () => {
    const base = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
    const above100k = { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 };
    const history = (laterRates) => ({ entries: [
      { effectiveFrom: '2026-12-08', prices: { 'claude-haiku-5-5': base } },
      { effectiveFrom: '2026-12-30', prices: { 'claude-haiku-5-5': laterRates } },
    ] });
    const at = Date.parse('2026-12-10');

    it('take the tier from a later snapshot with the same base rates', () => {
      const h = history({ ...base, above100k });
      assert.deepEqual(resolvePricing(h, 'claude-haiku-5-5', at), { ...base, above100k });
      assert.deepEqual(resolvePricing(h, 'claude-haiku-5-5-20261201', at), { ...base, above100k });
    });

    it('stay untiered when the later base rates differ', () => {
      const h = history({ ...base, input: 0.2, above100k });
      assert.deepEqual(resolvePricing(h, 'claude-haiku-5-5', at), base);
    });
  });

  it('unknown model returns null', () => {
    assert.equal(resolvePricing(h, 'gpt-4', Date.parse('2026-10-01')), null);
  });
  it('NaN timestamp (unparseable date) uses latest entry, not the oldest', () => {
    assert.equal(resolvePricing(h, 'claude-sonnet-5', Date.parse('not-a-date')).input, 3);
  });
});

describe('the shipped seed', () => {
  const seed = require('./pricing-seed.json');
  // Input, output, cache read and five-minute cache write, from Anthropic's pricing page
  const published = {
    'claude-opus-5-6': [4, 20, 0.2, 5],
    'claude-opus-5-5': [4, 20, 0.2, 5],
    'claude-sonnet-5-6': [2, 10, 0.1, 2.5],
    'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
    'claude-fable-5-2': [8, 40, 0.2, 10],
    'claude-fable-5-1': [10, 50, 0.25, 12.5],
    'claude-mythos-5-2': [8, 40, 0.2, 10],
    'claude-mythos-5-1': [10, 50, 0.25, 12.5],
  };
  for (const [model, expected] of Object.entries(published)) {
    it(`prices ${model} at its own rates, not an older version's`, () => {
      const { input, output, cacheRead, cacheWrite, above100k } = resolvePricing(seed, model, Date.parse('2026-12-31'));
      const actual = [input, output, cacheRead, cacheWrite];
      assert.ok(actual.every((rate, i) => Math.abs(rate - expected[i]) < 1e-12), `${actual} != ${expected}`);
      assert.equal(above100k, undefined);
    });
  }
});

describe('matchConfigPricing', () => {
  const table = {
    'claude-sonnet-5': { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
  };
  it('matches exact model id', () => {
    assert.equal(matchConfigPricing(table, 'claude-sonnet-5'), table['claude-sonnet-5']);
  });
  it('matches by prefix for dated model ids', () => {
    assert.equal(matchConfigPricing(table, 'claude-sonnet-5-20260601'), table['claude-sonnet-5']);
  });
  it('returns null when nothing matches', () => {
    assert.equal(matchConfigPricing(table, 'claude-opus-5'), null);
  });
});

describe('init and refresh', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { init, getHistory, refresh, _resetForTesting } = require('./pricing');

  it('initializes history from seed when missing and appends on refresh', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const seedPath = path.join(dir, 'seed.json');
    const historyPath = path.join(dir, 'history.json');
    fs.writeFileSync(seedPath, JSON.stringify({ entries: [{ effectiveFrom: '2025-01-01', prices: { 'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } }] }));
    init({ historyPath, seedPath });
    assert.equal(getHistory().entries.length, 1);
    const fakeFetch = async () => ({ ok: true, json: async () => ({ 'claude-opus-5': { litellm_provider: 'anthropic', input_cost_per_token: 6e-6, output_cost_per_token: 2.5e-5 } }) });
    assert.equal(await refresh(fakeFetch), true);
    assert.equal(getHistory().entries.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(historyPath)).entries.length, 2);
  });
  it('refresh failure resolves false and keeps history', async () => {
    const failFetch = async () => { throw new Error('offline'); };
    const log = mock.method(console, 'log', () => {});
    try {
      assert.equal(await refresh(failFetch), false);
      assert.deepEqual(log.mock.calls.map(c => c.arguments), [['pricing: using last known prices (offline)']]);
    } finally {
      log.mock.restore();
    }
  });
  it('gives up on a stalled response and keeps history', async () => {
    const http = require('node:http');
    const { once } = require('node:events');
    // Sends the start of a body and never the rest
    const stalled = http.createServer((req, res) => res.write('{')).listen(0, '127.0.0.1');
    await once(stalled, 'listening');
    const stalledFetch = (url, options) => fetch(`http://127.0.0.1:${stalled.address().port}`, options);
    const entries = getHistory().entries.length;
    const log = mock.method(console, 'log', () => {});
    try {
      assert.equal(await refresh(stalledFetch, 100), false);
      assert.deepEqual(log.mock.calls.map(c => c.arguments), [['pricing: using last known prices (The operation was aborted due to timeout)']]);
      assert.equal(getHistory().entries.length, entries);
    } finally {
      log.mock.restore();
      stalled.closeAllConnections();
      stalled.close();
    }
  });
  describe('a response that prices no Claude model', () => {
    const responses = {
      'an empty object': {},
      'null': null,
      'only other providers': { 'gpt-x': { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 } },
      'Claude models without rates': { 'claude-opus-5': { litellm_provider: 'anthropic' } },
    };
    for (const [name, body] of Object.entries(responses)) {
      it(`keeps the last known prices and logs it: ${name}`, async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-empty-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const historyPath = path.join(dir, 'history.json');
        const known = { entries: [{ effectiveFrom: '2025-01-01', prices: { 'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } }] };
        fs.writeFileSync(historyPath, JSON.stringify(known));
        init({ historyPath });
        const log = t.mock.method(console, 'log', () => {});

        assert.equal(await refresh(async () => ({ ok: true, json: async () => body })), false);

        assert.deepEqual(log.mock.calls.map(c => c.arguments), [['pricing: using last known prices (no Claude prices in the response)']]);
        assert.deepEqual(getHistory(), known);
        assert.deepEqual(JSON.parse(fs.readFileSync(historyPath, 'utf-8')), known);
        assert.equal(resolvePricing(getHistory(), 'claude-opus-5', Date.now()).input, 5);
      });
    }
  });
  it('re-seeds and does not throw when the history file is corrupt', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-corrupt-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const seedPath = path.join(dir, 'seed.json');
    const historyPath = path.join(dir, 'history.json');
    fs.writeFileSync(seedPath, JSON.stringify({ entries: [{ effectiveFrom: '2025-01-01', prices: { 'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } }] }));
    fs.writeFileSync(historyPath, '{not valid json');
    const log = mock.method(console, 'log', () => {});
    try {
      assert.doesNotThrow(() => init({ historyPath, seedPath }));
      assert.deepEqual(log.mock.calls.map(c => c.arguments), [['pricing: history corrupt, re-seeded']]);
    } finally {
      log.mock.restore();
    }
    assert.equal(getHistory().entries.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(historyPath, 'utf-8')).entries.length, 1);
  });
  it('refresh resolves false instead of throwing when pre-init', async () => {
    _resetForTesting();
    const fakeFetch = async () => ({ ok: true, json: async () => ({ 'claude-opus-5': { litellm_provider: 'anthropic', input_cost_per_token: 6e-6, output_cost_per_token: 2.5e-5 } }) });
    const log = mock.method(console, 'log', () => {});
    try {
      assert.equal(await refresh(fakeFetch), false);
      assert.deepEqual(log.mock.calls.map(c => c.arguments), [['pricing: using last known prices (pricing.init() not called)']]);
    } finally {
      log.mock.restore();
    }
  });
});

describe('init without a usable seed', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { init, getHistory, getPricing, refresh, _resetForTesting, _setConfigForTest } = require('./pricing');

  const scratch = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-unseeded-'));
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      _resetForTesting();
    });
    _resetForTesting();
    _setConfigForTest({});
    return { seedPath: path.join(dir, 'seed.json'), historyPath: path.join(dir, 'history.json') };
  };
  const logged = (method) => method.mock.calls.map((c) => c.arguments.join(' '));
  const NO_SEED = /^pricing: no prices until a refresh succeeds, seed unreadable \(.+\)$/;
  const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const fetched = async () => ({ ok: true, json: async () => ({ 'claude-opus-5': { litellm_provider: 'anthropic', input_cost_per_token: 6e-6, output_cost_per_token: 2.5e-5 } }) });

  const seeds = {
    'is missing': null,
    'is not JSON': '{not valid json',
    'is null': 'null',
    'has no entry list': '{}',
    'lists no entries': '{"entries":[]}',
  };
  for (const [name, content] of Object.entries(seeds)) {
    it(`starts with no prices and saves nothing when the seed ${name}`, (t) => {
      const paths = scratch(t);
      if (content !== null) fs.writeFileSync(paths.seedPath, content);
      const log = t.mock.method(console, 'log', () => {});
      const warn = t.mock.method(console, 'warn', () => {});

      init(paths);

      assert.deepEqual(getHistory(), { entries: [] });
      assert.equal(logged(log).length, 1);
      assert.match(logged(log)[0], NO_SEED);
      assert.deepEqual(getPricing('claude-opus-5', Date.parse('2026-01-01')), FREE);
      assert.deepEqual(logged(warn), ['pricing: no rate for model "claude-opus-5", falling back to sonnet/$0']);
      assert.equal(fs.existsSync(paths.historyPath), false);
    });
  }

  it('warns once for each model that has no rate', (t) => {
    const paths = scratch(t);
    t.mock.method(console, 'log', () => {});
    const warn = t.mock.method(console, 'warn', () => {});
    init(paths);

    for (const model of ['claude-opus-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-5', 'claude-sonnet-5']) {
      assert.deepEqual(getPricing(model, null), FREE);
    }

    assert.deepEqual(logged(warn), [
      'pricing: no rate for model "claude-opus-5", falling back to sonnet/$0',
      'pricing: no rate for model "claude-sonnet-5", falling back to sonnet/$0',
    ]);
  });

  it('prices messages of any date once a refresh succeeds, and saves the prices', async (t) => {
    const paths = scratch(t);
    t.mock.method(console, 'log', () => {});
    init(paths);

    assert.equal(await refresh(fetched), true);

    assert.equal(getPricing('claude-opus-5', Date.parse('2020-01-01')).input, 6);
    assert.equal(getPricing('claude-opus-5', null).input, 6);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.historyPath, 'utf-8')), getHistory());
  });

  it('leaves a corrupt history file in place until a refresh replaces it', async (t) => {
    const paths = scratch(t);
    fs.writeFileSync(paths.historyPath, '{not valid json');
    const log = t.mock.method(console, 'log', () => {});

    init(paths);

    assert.deepEqual(getHistory(), { entries: [] });
    assert.equal(logged(log).length, 2);
    assert.match(logged(log)[0], NO_SEED);
    assert.equal(logged(log)[1], 'pricing: history corrupt');
    assert.equal(fs.readFileSync(paths.historyPath, 'utf-8'), '{not valid json');
    assert.equal(await refresh(fetched), true);
    assert.equal(JSON.parse(fs.readFileSync(paths.historyPath, 'utf-8')).entries.length, 1);
  });

  const SEED = { entries: [{ effectiveFrom: '2025-01-01', prices: { 'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } }] };

  for (const content of ['null', '{}', '{"entries":[]}']) {
    it(`re-seeds a history file that holds ${content}`, (t) => {
      const paths = scratch(t);
      fs.writeFileSync(paths.seedPath, JSON.stringify(SEED));
      fs.writeFileSync(paths.historyPath, content);
      const log = t.mock.method(console, 'log', () => {});

      init(paths);

      assert.deepEqual(logged(log), ['pricing: history corrupt, re-seeded']);
      assert.deepEqual(getHistory(), SEED);
    });
  }

  it('uses the seed prices when the history cannot be saved', (t) => {
    const paths = scratch(t);
    fs.writeFileSync(paths.seedPath, JSON.stringify(SEED));
    paths.historyPath = path.join(paths.seedPath, 'history.json'); // under a file, so unwritable
    const log = t.mock.method(console, 'log', () => {});

    init(paths);

    assert.deepEqual(getHistory(), SEED);
    assert.equal(logged(log).length, 1);
    assert.match(logged(log)[0], /^pricing: seed prices not saved \(.+\)$/);
  });
});

describe('getPricing with lazy init', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  it('returns seed pricing without explicit init when config is empty', () => {
    // The default history path is relative to the module, so a scratch copy keeps it out of the repo
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-lazy-'));
    try {
      fs.mkdirSync(path.join(root, 'server'));
      for (const file of ['pricing.js', 'pricing-seed.json', 'atomic-json.js']) {
        fs.copyFileSync(path.join(__dirname, file), path.join(root, 'server', file));
      }
      const { getPricing, _setConfigForTest } = require(path.join(root, 'server', 'pricing.js'));
      _setConfigForTest({});
      const price = getPricing('claude-opus-5', null);
      assert.ok(price, 'getPricing should return a price object');
      assert.equal(price.input, 5, 'should use seed pricing for opus input');
      assert.equal(price.output, 25, 'should use seed pricing for opus output');
      assert.ok(fs.existsSync(path.join(root, 'pricing-history.json')), 'should save the seeded history');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('getPricing with config override', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { getPricing, init, _resetForTesting, _setConfigForTest } = require('./pricing');

  const setup = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-override-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const seedPath = path.join(dir, 'seed.json');
    const historyPath = path.join(dir, 'history.json');
    fs.writeFileSync(seedPath, JSON.stringify({ entries: [{ effectiveFrom: '2025-01-01', prices: {
      'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    } }] }));
    _resetForTesting();
    init({ historyPath, seedPath });
  };

  it('exact match in the override table wins over history', (t) => {
    setup(t);
    _setConfigForTest({ pricing: { 'claude-opus-5': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } } });
    assert.deepEqual(getPricing('claude-opus-5', null), { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
    _resetForTesting();
  });

  it('prefix match in the override table wins over history', (t) => {
    setup(t);
    _setConfigForTest({ pricing: { 'claude-opus-5': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } } });
    assert.deepEqual(getPricing('claude-opus-5-20260601', null), { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
    _resetForTesting();
  });

  it('falls through to history when the model is not in the override table', (t) => {
    setup(t);
    _setConfigForTest({ pricing: { 'claude-sonnet-5': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } } });
    assert.deepEqual(getPricing('claude-opus-5', null), { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    _resetForTesting();
  });
});
