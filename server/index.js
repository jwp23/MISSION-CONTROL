const express = require('express');
const path = require('node:path');
const config = require('./config');
const scanner = require('./scanner');
const restore = require('./restore');
const sessionState = require('./session-state');
const timerange = require('./timerange');
const { monthlyRows, usagePoints } = require('./usage-points');
const beads = require('./beads');
const { shareRunning } = require('./session-scan');
const { parsePageQuery, PageQueryError } = require('./session-page');
const planUsage = require('./plan-usage');
const { serveJsx } = require('./jsx');

const app = express();
app.disable('x-powered-by');
// A web page can rebind its own DNS name to 127.0.0.1; its requests still carry that name
app.use((req, res, next) => {
  if (['localhost', '127.0.0.1'].includes(req.hostname)) return next();
  res.status(403).json({ error: 'Forbidden host' });
});
app.use(express.json());
const publicDir = path.join(__dirname, '..', 'public');
app.use(serveJsx(publicDir));
app.use(express.static(publicDir, { dotfiles: 'ignore' }));

// Load config and session state on startup
config.load();
sessionState.load();

// Initialize pricing with history persistence
const pricing = require('./pricing');
pricing.init({});
const firstRefresh = pricing.refresh().then((changed) => { if (changed) console.log('pricing: history updated from LiteLLM'); }).catch(console.error);
pricing.startAutoRefresh();

const sources = require('./sources');
const { openIndex, getMeta } = require('./session-index');
const { refreshIndex, knownMirror } = require('./index-refresh');
const { trackUnreadable } = require('./unreadable-paths');
const queries = require('./index-queries');

const index = openIndex();

// Which machine we are running on, per agent-downlink; null without a mirror.
// Its copy of a session is the one that counts when several machines hold it.
let localMachine = null;

// Paths that the last refresh lacked the permission to read
let unreadablePaths = [];

/** Note the running sessions that may not be read. The routes that list them deal with any other error. */
function checkActiveSessions(unreadable) {
  try {
    scanner.getActiveSessions(unreadable);
  } catch {
    // Not a reason for the refresh to fail
  }
}

/** Bring the index up to date with every source. */
async function readSources() {
  await firstRefresh; // new prices mean recalculating every cost, so wait for them
  const unreadable = trackUnreadable();
  try {
    checkActiveSessions(unreadable);
    const resolved = sources.resolveSources({ unreadable, knownMirror: knownMirror(index) });
    localMachine = resolved.localMachine;
    await refreshIndex(index, { ...resolved, unreadable });
  } finally {
    unreadablePaths = unreadable.paths();
  }
}

// Every refresh goes through here, so only one runs at a time and each failure is logged once
const sessionScan = shareRunning(async () => {
  try {
    await readSources();
  } catch (err) {
    console.error(`Failed to scan sessions: ${err.message}`);
    throw err;
  }
});

const isBuilt = () => getMeta(index.db, 'built') === '1';

/** The index as the last refresh left it. Before the first ever has ended, waits for it. */
async function builtIndex() {
  if (!isBuilt()) await sessionScan.settled();
  // Without this, a failed first build would show as a history without sessions
  if (!isBuilt()) throw new Error('The sessions could not be read. The server log says why.');
  return index.db;
}

/** What session-state.js and config.json add to sessions, as the queries take it. */
const additions = () => ({
  overrides: sessionState.get().sessions,
  multiplier: config.get().timeSaved.multiplier
});

// --- API Routes ---

// List all discovered projects with aggregate stats
app.get('/api/projects', async (req, res) => {
  try {
    await sessionScan.start();
    res.json(queries.projectRows(index.db, queries.scopeOf({ machine: req.query.machine }), additions()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One page of sessions, sorted and searched
app.get('/api/sessions', async (req, res) => {
  try {
    const page = parsePageQuery(req.query);
    const db = await builtIndex();
    res.json(queries.sessionPage(db, queries.scopeOf(req.query), page, additions()));
  } catch (err) {
    res.status(err instanceof PageQueryError ? 400 : 500).json({ error: err.message });
  }
});

// Per-machine totals for the current project and window; [] when single-source
app.get('/api/machines', async (req, res) => {
  try {
    const scope = queries.scopeOf({ ...req.query, machine: null });
    res.json(queries.machineRows(await builtIndex(), scope, additions()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Machines whose transcripts are a copy of another machine's; [] when healthy.
// Unscoped on purpose — a copied history is a mirror problem, not a view problem.
app.get('/api/duplicates', async (req, res) => {
  try {
    res.json(queries.duplicateRows(await builtIndex()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Paths the last refresh was not allowed to read, so their sessions may be missing or out of date; [] when healthy
app.get('/api/unreadable', (req, res) => {
  res.json(unreadablePaths);
});

// Get detailed metrics for a single session
app.get('/api/sessions/:sessionId', async (req, res) => {
  try {
    const detail = queries.sessionDetail(await builtIndex(), req.params.sessionId, additions());

    if (detail) {
      res.json(detail);
    } else {
      res.status(404).json({ error: 'Session not found' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Global aggregate stats
app.get('/api/stats', async (req, res) => {
  try {
    const { projectCount, ...aggregate } = queries.totals(await builtIndex(), queries.scopeOf(req.query), additions());
    const activeSessions = scanner.getActiveSessions();

    res.json({
      ...aggregate,
      activeSessions,
      localMachine,
      projectCount,
      multiplier: config.get().timeSaved.multiplier
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Usage for the charts — `points` per day, week or month depending on the length of the
// window, and the same usage per day as `days`
app.get('/api/usage-stats', async (req, res) => {
  try {
    const scope = queries.scopeOf(req.query);
    const days = queries.dailyRows(await builtIndex(), scope);
    res.json({ ...usagePoints(days, scope.range, Date.now(), scope.timeZone), days });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Monthly stats — aggregate tokens and cost per month
app.get('/api/monthly-stats', async (req, res) => {
  try {
    res.json(monthlyRows(queries.dailyRows(await builtIndex(), queries.scopeOf(req.query))));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Active sessions
app.get('/api/active', (req, res) => {
  try {
    res.json(scanner.getActiveSessions());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claude Desktop's latest rate-limit reading; null when the app has none
app.get('/api/plan-usage', (req, res) => {
  res.json(planUsage.readPlanUsage());
});

// Restore a session in the configured terminal
app.post('/api/restore/:sessionId', async (req, res) => {
  try {
    const { cwd } = req.body;
    if (!cwd) return res.status(400).json({ error: 'cwd is required' });

    // Cowork sessions ran inside the Desktop app's VM; there is no CLI resume for them
    const session = queries.sessionDetail(await builtIndex(), req.params.sessionId, additions());
    if (session?.source === 'cowork') {
      return res.status(400).json({ error: 'Cowork sessions cannot be resumed from the dashboard' });
    }

    const terminal = config.get().terminal || 'ghostty';
    const result = await restore.restoreSession(req.params.sessionId, cwd, terminal);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Config endpoints
app.get('/api/config', (req, res) => {
  res.json(config.get());
});

/** Whether `value` can turn a session's duration into an estimate of the manual time. */
const isUsableMultiplier = (value) => Number.isFinite(value) && value > 0;

app.put('/api/config', (req, res) => {
  try {
    if (Object.hasOwn(req.body, 'timeSaved') && !isUsableMultiplier(req.body.timeSaved?.multiplier)) {
      return res.status(400).json({ error: 'timeSaved.multiplier must be a number above 0' });
    }
    const updated = config.save(req.body);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Session status (WIP tracking)
app.put('/api/sessions/:sessionId/status', (req, res) => {
  try {
    const { status, note } = req.body;
    // A missing status is refused too: only an explicit null clears the mark
    if (![null, 'wip', 'complete'].includes(status)) {
      return res.status(400).json({ error: 'Status must be "wip", "complete", or null' });
    }
    const result = sessionState.setStatus(req.params.sessionId, status, note);
    res.json({ sessionId: req.params.sessionId, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/sessions/:sessionId/summary', (req, res) => {
  try {
    const { summary } = req.body;
    if (typeof summary !== 'string') {
      return res.status(400).json({ error: 'summary must be a string' });
    }
    const result = sessionState.setSummary(req.params.sessionId, summary);
    res.json({ sessionId: req.params.sessionId, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// WIP marks, each with where its session lives so every project can be counted
app.get('/api/wip', async (req, res) => {
  try {
    res.json(queries.wipSessions(await builtIndex(), additions().overrides));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/beads', async (req, res) => {
  try {
    const range = timerange.parseRange(req.query);
    // Never scans: the sessions already read will do
    const projects = queries.projectFolders(await builtIndex())
      .filter((p) => p.hasBeads && (!req.query.project || p.key === req.query.project));
    const results = await Promise.all(projects.map(async (p) => ({ name: p.name, ...await beads.getBeadRecords(p.localPath) })));
    const { created, closed } = beads.countBeads(results.flatMap((e) => e.records), range);
    const failed = results.filter((e) => !e.ok).map((e) => e.name);
    res.json({ hasBeads: projects.length > 0, created, closed, machine: localMachine, failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Start server
const cfg = config.get();
const port = cfg.port || 9000;
// Loopback only: the API has no authentication
app.listen(port, '127.0.0.1', () => {
  console.log(`CC-Mission-Control running at http://localhost:${port}`);
  // Requests can be answered before the first refresh gets to this, which will log what is wrong
  const { sources: list, localMachine: machine } = sources.resolveSources({
    unreadable: trackUnreadable(() => {}), log: () => {}, knownMirror: knownMirror(index)
  });
  localMachine = machine;
  console.log(`Sources: ${list.map(s => s.machine ?? 'local').join(', ')}`);
  console.log(`Claude data: ${cfg.claudeDir}`);
  sessionScan.start().catch(() => {}); // logged by the scan itself
});
