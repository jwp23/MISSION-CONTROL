/**
 * Compare the session index with the in-memory path over the real sources:
 * `node server/compare-index.js`. Prints every session that differs, and fails
 * when there is one. The index is built in memory, so its file is not touched.
 */
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { buildHistoryIndex } = require('./parser');
const queries = require('./index-queries');
const { refreshIndex } = require('./index-refresh');
const scanner = require('./scanner');
const scope = require('./scope');
const { openIndex } = require('./session-index');
const { resolveSources } = require('./sources');
const { dailyUsage } = require('./usage-points');

// Dollars. Adding the same costs in another order changes their last digits
const COST_TOLERANCE = 1e-9;

const isObject = (value) => value !== null && typeof value === 'object' && !(value instanceof Date);
let largestCostDifference = 0;

/** Where two values differ, as [field, in memory, in the index]. The order of an object's keys does not count. */
function differences(memory, indexed, field = '') {
  if (isObject(memory) && isObject(indexed)) {
    const keys = new Set([...Object.keys(memory), ...Object.keys(indexed)]);
    return Array.from(keys).flatMap((key) => differences(memory[key], indexed[key], `${field}.${key}`));
  }
  if (/cost$/i.test(field) && typeof memory === 'number' && typeof indexed === 'number') {
    const difference = Math.abs(memory - indexed);
    largestCostDifference = Math.max(largestCostDifference, difference);
    return difference <= COST_TOLERANCE ? [] : [[field, memory, indexed]];
  }
  return isDeepStrictEqual(memory, indexed) ? [] : [[field, memory, indexed]];
}

function report(name, found) {
  for (const [field, memory, indexed] of found) {
    console.log(`${name}${field}: ${JSON.stringify(memory)} in memory, ${JSON.stringify(indexed)} in the index`);
  }
}

async function readInMemory({ sources, localMachine }) {
  const histories = new Map();
  for (const source of sources.filter((s) => s.kind !== 'cowork')) {
    histories.set(source.machine, await buildHistoryIndex(path.join(path.dirname(source.projectsDir), 'history.jsonl')));
  }
  return scope.scopedSessions(await scanner.discoverSessions(sources, histories), {}, localMachine);
}

/** Print the sessions that only one side has or that differ in any field. Returns how many there are. */
function compareSessions(db, sessions) {
  const indexed = new Map(db.prepare('SELECT path, session_id FROM sessions WHERE shadowed_by IS NULL').all()
    .map((row) => [row.path, row.session_id]));
  const withoutId = sessions.filter((s) => !s.sessionId).length;
  let different = 0;
  let compared = 0;
  for (const { messages, ...session } of sessions) {
    if (!indexed.delete(session.filePath)) {
      report(session.filePath, [['', 'present', 'absent']]);
      different++;
    } else if (session.sessionId) {
      const found = differences(session, queries.sessionDetail(db, session.sessionId, {}));
      report(session.sessionId, found);
      different += found.length > 0 ? 1 : 0;
      compared++;
    }
  }
  for (const filePath of indexed.keys()) report(filePath, [['', 'absent', 'present']]);
  console.log(`${compared} sessions compared, ${withoutId} without an id counted only in the totals, `
    + `${different + indexed.size} different`);
  return different + indexed.size;
}

/** Print the differences in what the routes add up over all sessions. Returns how many there are. */
function compareTotals(db, sessions) {
  const everything = queries.scopeOf({});
  const projectCount = new Set(sessions.map((s) => s.projectKey)).size;
  const found = [
    ['totals', { ...scanner.aggregateSessions(sessions), projectCount }, queries.totals(db, everything, {})],
    ['projects', scope.groupProjects(sessions, os.homedir()), queries.projectRows(db, everything, {})],
    ['machines', scope.machinesSummary(sessions), queries.machineRows(db, everything, {})],
    ['days', dailyUsage(sessions), queries.dailyRows(db, everything)]
  ].map(([name, memory, indexed]) => {
    const inTotal = differences(memory, indexed);
    report(name, inTotal);
    return inTotal.length;
  }).reduce((a, b) => a + b, 0);
  console.log(`totals, projects, machines and days: ${found} different`);
  return found;
}

async function main() {
  require('./pricing').init({});
  const resolved = resolveSources();
  const listing = scanner.listTranscripts(resolved.sources);
  console.log(`${listing.length} files on ${resolved.sources.map((s) => s.machine ?? 'local').join(', ')}`);

  const index = openIndex({ path: ':memory:' });
  await refreshIndex(index, resolved);
  const sessions = await readInMemory(resolved);
  if (!isDeepStrictEqual(scanner.listTranscripts(resolved.sources), listing)) {
    throw new Error('transcripts changed during the comparison; run it again');
  }

  const different = compareSessions(index.db, sessions) + compareTotals(index.db, sessions);
  console.log(`largest cost difference: ${largestCostDifference} dollars (allowed: ${COST_TOLERANCE})`);
  if (different > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`compare-index: ${err.message}`);
  process.exitCode = 1;
});
