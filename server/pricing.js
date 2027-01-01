'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
// The first session scan waits for a refresh, so a stalled one must end
const FETCH_TIMEOUT_MS = 5000;

let moduleHistory = null;
let moduleHistoryPath = null;
// A model with no rate is warned about once, not for each of its messages
const unpricedModels = new Set();

// `suffix` selects a LiteLLM price tier: '' is the base rate.
function ratesFrom(v, suffix) {
  const perMillion = (field) => (v[`${field}${suffix}`] || 0) * 1e6;
  return {
    input: perMillion('input_cost_per_token'),
    output: perMillion('output_cost_per_token'),
    cacheRead: perMillion('cache_read_input_token_cost'),
    cacheWrite: perMillion('cache_creation_input_token_cost'),
  };
}

function normalizeLitellm(json) {
  const out = {};
  for (const [key, v] of Object.entries(json || {})) {
    if (v?.litellm_provider !== 'anthropic' || !key.startsWith('claude')) continue;
    if (typeof v.input_cost_per_token !== 'number' || typeof v.output_cost_per_token !== 'number') continue;
    out[key] = ratesFrom(v, '');
    if (typeof v.input_cost_per_token_above_100k_tokens === 'number'
      && typeof v.output_cost_per_token_above_100k_tokens === 'number') {
      out[key].above100k = ratesFrom(v, '_above_100k_tokens');
    }
  }
  return out;
}

// simpler deep-equal: stringify with sorted keys at each level
function sortedStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(sortedStringify).join(',') + ']';
  return '{' + Object.keys(v).sort((a, b) => a.localeCompare(b)).map((k) => JSON.stringify(k) + ':' + sortedStringify(v[k])).join(',') + '}';
}

function appendIfChanged(history, snapshot, dateStr) {
  const last = history.entries[history.entries.length - 1];
  if (last && sortedStringify(last.prices) === sortedStringify(snapshot)) return false;
  history.entries.push({ effectiveFrom: dateStr, prices: snapshot });
  return true;
}

function matchConfigPricing(table, model) {
  if (table[model]) return table[model];
  for (const key of Object.keys(table)) {
    if (model.startsWith(key.split('-').slice(0, -1).join('-'))) {
      return table[key];
    }
  }
  return null;
}

function entryEffectiveAt(entries, timestampMs) {
  if (!Number.isFinite(timestampMs)) return entries[entries.length - 1];
  for (let i = entries.length - 1; i >= 0; i--) {
    if (Date.parse(entries[i].effectiveFrom) <= timestampMs) return entries[i];
  }
  return entries[0];
}

// A name that ends part way through a number is of another version:
// claude-fable-5-2 is not the name of claude-fable-5-20260601.
function isNameOf(name, model) {
  return model.startsWith(name) && !/^\d/.test(model.slice(name.length));
}

// The name that the price source has, or had, for a model: dated ids can be
// listed without their date. Looking in every snapshot keeps a model that is not
// listed in one of them from taking the rates of an older version that is.
function listedName(entries, model) {
  if (entries.some((e) => e.prices[model])) return model;
  let name = null;
  for (const { prices } of entries) {
    for (const key of Object.keys(prices)) {
      if (isNameOf(key, model) && (!name || key.length > name.length)) name = key;
    }
  }
  return name;
}

// A dated id and its undated name are one model, so a snapshot that lists only
// the undated name prices both.
function listedRates(prices, name) {
  return prices[name] ?? prices[name.replace(/-\d{8}$/, '')];
}

// A model that is no longer listed keeps its last rates. One can also be in use
// before it is listed, and then takes its first.
function ratesInForce(entries, entry, name) {
  const next = entries.indexOf(entry) + 1;
  const isListed = (e) => listedRates(e.prices, name);
  const listing = entries.slice(0, next).findLast(isListed) ?? entries.slice(next).find(isListed);
  return listedRates(listing.prices, name);
}

function hasSameBaseRates(a, b) {
  return ['input', 'output', 'cacheRead', 'cacheWrite'].every((k) => a[k] === b[k]);
}

// A snapshot can lack a tier that was already being charged. A later snapshot's
// tier applies to it only while the base rates are the same.
function withLaterTier(entries, entry, name, rates) {
  if (rates.above100k) return rates;
  for (const later of entries.slice(entries.indexOf(entry) + 1)) {
    const next = listedRates(later.prices, name);
    if (next?.above100k && hasSameBaseRates(rates, next)) return { ...rates, above100k: next.above100k };
  }
  return rates;
}

function resolvePricing(history, model, timestampMs) {
  const entries = history.entries;
  if (!entries.length) return null;
  const name = listedName(entries, model);
  if (!name) return null;
  const entry = entryEffectiveAt(entries, timestampMs);
  return withLaterTier(entries, entry, name, ratesInForce(entries, entry, name));
}

function writeHistoryAtomic(historyPath, history) {
  const tmpPath = `${historyPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(history, null, 2));
  fs.renameSync(tmpPath, historyPath);
}

function readHistory(file) {
  const history = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!history?.entries?.length) throw new Error('no price entries');
  return history;
}

// Pricing must never stop the server, so a seed that cannot be used or saved is
// only logged. An unusable seed saves nothing, so a start before any refresh has
// saved a history reads the seed again.
function seedHistory(historyPath, seedPath) {
  let seed;
  try {
    seed = readHistory(seedPath);
  } catch (err) {
    console.log(`pricing: no prices until a refresh succeeds, seed unreadable (${err.message})`);
    return { entries: [] };
  }
  try {
    writeHistoryAtomic(historyPath, seed);
  } catch (err) {
    console.log(`pricing: seed prices not saved (${err.message})`);
  }
  return seed;
}

function init(opts = {}) {
  moduleHistoryPath = opts.historyPath || path.join(__dirname, '..', 'pricing-history.json');
  const seedPath = opts.seedPath || path.join(__dirname, 'pricing-seed.json');

  if (!fs.existsSync(moduleHistoryPath)) {
    moduleHistory = seedHistory(moduleHistoryPath, seedPath);
    return moduleHistory;
  }
  try {
    moduleHistory = readHistory(moduleHistoryPath);
  } catch {
    moduleHistory = seedHistory(moduleHistoryPath, seedPath);
    console.log(moduleHistory.entries.length ? 'pricing: history corrupt, re-seeded' : 'pricing: history corrupt');
  }
  return moduleHistory;
}

function getHistory() {
  if (!moduleHistory) throw new Error('pricing.init() not called');
  return moduleHistory;
}

async function refresh(fetchFn = global.fetch, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    if (!moduleHistory) throw new Error('pricing.init() not called');

    const res = await fetchFn(LITELLM_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const normalized = normalizeLitellm(json);
    // While an empty snapshot is the latest one, messages cost $0
    if (!Object.keys(normalized).length) throw new Error('no Claude prices in the response');
    const today = new Date().toISOString().slice(0, 10);
    const changed = appendIfChanged(moduleHistory, normalized, today);
    if (changed) {
      writeHistoryAtomic(moduleHistoryPath, moduleHistory);
    }
    return changed;
  } catch (err) {
    console.log(`pricing: using last known prices (${err.message})`);
    return false;
  }
}

function startAutoRefresh(intervalMs = 24 * 60 * 60 * 1000) {
  const timer = setInterval(refresh, intervalMs);
  timer.unref();
}

function _resetForTesting() {
  moduleHistory = null;
  moduleHistoryPath = null;
  testConfig = null;
  unpricedModels.clear();
}

let testConfig = null;

function _setConfigForTest(c) {
  testConfig = c;
}

function getPricing(model, timestampMs) {
  const cfg = testConfig || require('./config').get();
  if (cfg.pricing && Object.keys(cfg.pricing).length) {
    const p = matchConfigPricing(cfg.pricing, model);
    if (p) return p;
  }
  const history = moduleHistory ?? init({});
  const resolved = resolvePricing(history, model, timestampMs);
  if (resolved) return resolved;
  if (!unpricedModels.has(model)) {
    unpricedModels.add(model);
    console.warn(`pricing: no rate for model "${model}", falling back to sonnet/$0`);
  }
  const latest = history.entries[history.entries.length - 1];
  return latest?.prices['claude-sonnet-5'] || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

module.exports = {
  LITELLM_URL,
  normalizeLitellm,
  appendIfChanged,
  matchConfigPricing,
  resolvePricing,
  getPricing,
  init,
  getHistory,
  refresh,
  startAutoRefresh,
  _resetForTesting,
  _setConfigForTest
};
