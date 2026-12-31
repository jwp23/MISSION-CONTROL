/**
 * Check the dashboard's token counts against Claude Code's own. Claude Code
 * records per-model totals for the last session of each project in
 * ~/.claude.json, computed independently of the transcripts we parse, so a
 * wrong assumption about the transcript format shows up as a disagreement.
 *
 * The two never match exactly (a resumed session restarts Claude Code's
 * count, for one), so only the typical recent session is judged.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionDetail } = require('./index-queries');
const { refreshIndex } = require('./index-refresh');
const { openIndex } = require('./session-index');

const RECENT_SESSIONS = 10;
const HIGHEST_MEDIAN = 1.15;
const LOWEST_MEDIAN = 0.5;

const sum = (values) => values.reduce((a, b) => a + b, 0);

function recordedTokens(u) {
  return (u.inputTokens || 0) + (u.outputTokens || 0)
    + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
}

/** The name of a project's folder under ~/.claude/projects. */
const folderName = (cwd) => cwd.replaceAll(/[^a-zA-Z0-9]/g, '-');

/** The last session Claude Code recorded for each project, where we can read it, by project path. */
async function readLastSessions(projectsDir, projects) {
  const index = openIndex({ path: ':memory:' });
  try {
    const folders = projects.map(([cwd]) => folderName(cwd));
    await refreshIndex(index, { sources: [{ machine: null, projectsDir, folders }] });
    return new Map(projects.map(([cwd, p]) => [cwd, sessionDetail(index.db, p.lastSessionId, {})])
      .filter(([cwd, session]) => session?.encodedPath === folderName(cwd)));
  } finally {
    index.close();
  }
}

/**
 * One row per project whose last session we can read, newest first. Only models
 * present on both sides count: Claude Code also makes calls it never writes down.
 */
async function compareWithClaudeCode({ claudeDir, projects }) {
  const newestFirst = Object.entries(projects)
    .filter(([, p]) => p.lastSessionId && p.lastModelUsage)
    .sort(([, a], [, b]) => (b.lastStartTime || 0) - (a.lastStartTime || 0));

  const lastSessions = await readLastSessions(path.join(claudeDir, 'projects'), newestFirst);
  const rows = [];
  for (const [cwd, p] of newestFirst) {
    const session = lastSessions.get(cwd);
    if (!session) continue;

    const shared = Object.keys(p.lastModelUsage).filter(model => session.metrics.tokensByModel[model]);
    const theirs = sum(shared.map(model => recordedTokens(p.lastModelUsage[model])));
    if (!theirs) continue;
    const ours = sum(shared.map((model) => {
      const t = session.metrics.tokensByModel[model];
      return t.input + t.output + t.cacheRead + t.cacheWrite;
    }));
    rows.push({ sessionId: session.sessionId, ours, theirs });
  }
  return rows;
}

/** Judge the median ours/theirs ratio of the newest sessions. */
function verdict(rows) {
  const ratios = rows.slice(0, RECENT_SESSIONS).map(r => r.ours / r.theirs).sort((a, b) => a - b);
  if (ratios.length === 0) return { ok: true, median: null, sessions: 0 };
  const middle = ratios.length >> 1;
  const median = ratios.length % 2 ? ratios[middle] : (ratios[middle - 1] + ratios[middle]) / 2;
  return { ok: median >= LOWEST_MEDIAN && median <= HIGHEST_MEDIAN, median, sessions: ratios.length };
}

/** Claude Code's per-project record; empty where Claude Code has never run. */
function claudeCodeProjects(statePath) {
  if (!fs.existsSync(statePath)) return {};
  return JSON.parse(fs.readFileSync(statePath, 'utf8')).projects || {};
}

async function main() {
  require('./pricing').init({});
  const rows = await compareWithClaudeCode({
    claudeDir: require('./config').get().claudeDir,
    projects: claudeCodeProjects(path.join(os.homedir(), '.claude.json'))
  });
  const { ok, median, sessions } = verdict(rows);

  if (sessions === 0) {
    console.log('reconcile: no sessions to compare, skipped');
    return;
  }
  const summary = `reconcile: median of ${sessions} recent sessions is ${median.toFixed(2)}× Claude Code's token count`;
  if (ok) {
    console.log(summary);
    return;
  }
  console.error(`${summary}, outside ${LOWEST_MEDIAN}–${HIGHEST_MEDIAN}`);
  for (const r of rows.slice(0, RECENT_SESSIONS)) {
    console.error(`  ${r.sessionId}  ours ${r.ours}  theirs ${r.theirs}  ${(r.ours / r.theirs).toFixed(2)}×`);
  }
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`reconcile: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { compareWithClaudeCode, verdict };
