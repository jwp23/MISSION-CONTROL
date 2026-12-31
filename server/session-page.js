'use strict';
const SORT_FIELDS = ['firstTimestamp', 'lastTimestamp', 'projectName', 'machine', 'summary',
  'primaryModel', 'subagentCount', 'totalTokens', 'totalCost', 'durationMs', 'turnCount'];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

const textOrder = new Intl.Collator('en', { sensitivity: 'accent' }); // ignores case

class PageQueryError extends Error {
  constructor(parameter) {
    super(`Invalid ${parameter} parameter`);
    this.name = 'PageQueryError';
  }
}

function toCount(name, value, fallback, min) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min) throw new PageQueryError(name);
  return Number(value);
}

function toChoice(name, value, choices, fallback) {
  if (value === undefined) return fallback;
  if (!choices.includes(value)) throw new PageQueryError(name);
  return value;
}

/** The search, filter, order and page a request asks for. */
function parsePageQuery(query) {
  // A repeated parameter arrives as an array, scope parameters included
  for (const [name, value] of Object.entries(query)) {
    if (typeof value !== 'string') throw new PageQueryError(name);
  }
  return {
    q: (query.q ?? '').trim(),
    status: toChoice('status', query.status, ['wip'], null),
    sort: toChoice('sort', query.sort, SORT_FIELDS, 'firstTimestamp'),
    dir: toChoice('dir', query.dir, ['asc', 'desc'], 'desc'),
    offset: toCount('offset', query.offset, 0, 0),
    limit: Math.min(toCount('limit', query.limit, DEFAULT_LIMIT, 1), MAX_LIMIT)
  };
}

/** Ascending order of two column values; missing ones are lowest. */
function compareValues(a, b) {
  const missingA = a === null || a === undefined;
  const missingB = b === null || b === undefined;
  if (missingA || missingB) return Number(missingB) - Number(missingA);
  return typeof a === 'string' ? textOrder.compare(a, b) : a - b;
}

function compareIds(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function matches(row, needle) {
  return [row.summary, row.sessionName, row.sessionId, row.historyText]
    .some((text) => text?.toLowerCase().includes(needle));
}

/**
 * One page of the rows that pass the page's filter and search, and how many pass.
 * `historyText` is searched but not returned.
 */
function pageRows(rows, { q, status, sort, dir, offset, limit }) {
  const needle = q.toLowerCase();
  const found = rows.filter((row) => (!status || row.status === status) && (!needle || matches(row, needle)));
  const sign = dir === 'asc' ? 1 : -1;
  found.sort((a, b) => sign * compareValues(a[sort], b[sort]) || compareIds(a.sessionId, b.sessionId));
  return {
    total: found.length,
    rows: found.slice(offset, offset + limit).map(({ historyText, ...row }) => row)
  };
}

module.exports = { parsePageQuery, pageRows, PageQueryError, SORT_FIELDS, textOrder };
