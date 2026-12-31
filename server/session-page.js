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

module.exports = { parsePageQuery, PageQueryError, SORT_FIELDS, textOrder };
