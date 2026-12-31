'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { inRange } = require('./timerange');

const SUCCESS_TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000; // keep transient bd failures from being reported as "zero beads" for a full minute
const MAX_EXPORTS = 4;
const cache = new Map(); // projectPath -> { at, records, ok }
const pending = new Map(); // projectPath -> promise of the export under way
const waiting = []; // exports queued for a free slot
let exporting = 0;

function hasBeads(projectPath) {
  return fs.existsSync(path.join(projectPath, '.beads'));
}

function parseExport(stdout) {
  const records = [];
  for (const line of String(stdout).split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r._type && r._type !== 'issue') continue;
    records.push({ created_at: r.created_at || null, closed_at: r.closed_at || null, status: r.status || null });
  }
  return records;
}

function countBeads(records, range) {
  let created = 0, closed = 0;
  for (const r of records) {
    if (r.created_at && inRange(r.created_at, range)) created++;
    if (r.closed_at && inRange(r.closed_at, range)) closed++;
  }
  return { created, closed };
}

function runExport(projectPath) {
  return new Promise((resolve) => {
    execFile('bd', ['export', '-'], { cwd: projectPath, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve({ err, stdout });
    });
  });
}

async function inExportSlot(task) {
  // A finishing export hands its slot straight to the next in line
  if (exporting < MAX_EXPORTS) exporting++;
  else await new Promise((resolve) => waiting.push(resolve));
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else exporting--;
  }
}

async function exportRecords(projectPath, now, runner) {
  const { err, stdout } = await inExportSlot(() => runner(projectPath));
  // A project without a database has no beads; that is an answer, not a failure
  const ok = !err || err.message.includes('no beads database found');
  if (!ok) {
    console.warn(`[beads] bd export failed for ${projectPath}: ${err.message}`);
  }
  const records = err ? [] : parseExport(stdout);
  cache.set(projectPath, { at: now(), records, ok });
  return { records, ok };
}

// `now` and `runner` are injectable seams for tests; production callers use the defaults.
async function getBeadRecords(projectPath, { now = Date.now, runner = runExport } = {}) {
  const hit = cache.get(projectPath);
  if (hit && now() - hit.at < (hit.ok ? SUCCESS_TTL_MS : ERROR_TTL_MS)) {
    return { records: hit.records, ok: hit.ok };
  }
  if (!pending.has(projectPath)) {
    pending.set(projectPath, exportRecords(projectPath, now, runner).finally(() => pending.delete(projectPath)));
  }
  return pending.get(projectPath);
}

module.exports = { hasBeads, parseExport, countBeads, getBeadRecords };
