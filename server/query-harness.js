/** Test support: what the tests of index-queries.js share. */

const assert = require('node:assert/strict');
const path = require('node:path');

const { openIndex } = require('./session-index');
const { refreshIndex } = require('./index-refresh');
const { LOCAL, minutes, machineDir, write, sourcesOnDisk } = require('./transcript-tree');

const DAY = 24 * 60;
const MULTIPLIER = 3; // not the one in the config, which queries must not use

/** Session overrides, without a prototype as session-state.js keeps them. */
const overridesOf = (entries) => Object.assign(Object.create(null), entries);

/** The value with costs rounded, since their last digits depend on the order of adding. */
function rounded(value, key = '') {
  if (/cost$/i.test(key)) return Math.round(value * 1e9) / 1e9;
  if (Array.isArray(value)) return value.map((v) => rounded(v));
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rounded(v, k)]));
}

const assertSame = (actual, expected, message) => assert.deepEqual(rounded(actual), rounded(expected), message);

/** Also checks the order of keys, in which the dashboard lists models. */
function assertSameOrder(actual, expected, message) {
  assertSame(actual, expected, message);
  assert.equal(JSON.stringify(rounded(actual)), JSON.stringify(rounded(expected)), message);
}

function writeHistory(machine, entries) {
  write(path.join(machineDir(machine), 'history.jsonl'), entries);
}

async function builtIndex(file = ':memory:') {
  const index = openIndex({ path: file, codeFingerprint: 'test' });
  await refreshIndex(index, { sources: sourcesOnDisk(), localMachine: LOCAL });
  return index;
}

/** A line of history.jsonl. */
const typed = (sessionId, display, at, project = '/home/joe/work/app') =>
  ({ sessionId, display, timestamp: at === null ? undefined : minutes(at), project });

module.exports = { DAY, MULTIPLIER, overridesOf, assertSame, assertSameOrder, writeHistory, builtIndex, typed };
