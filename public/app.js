import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { accessNotice } from "./access-notice.mjs";
import { beadView } from "./bead-view.mjs";
import { clickableProps } from "./clickable-props.mjs";
import { formatCost, formatCount, formatDuration, formatPercent, formatTokens } from "./format.mjs";
import { jsonBody } from "./json-body.mjs";
import { shortModel } from "./model-series.mjs";
import { failedFigures, figureText, selectionLoads } from "./selection-figures.mjs";
import { wipCountsByProject } from "./session-list.mjs";
import { ChartsPanel } from "./charts-panel.js";
import { SessionsPane } from "./sessions-pane.js";

// Collapsed state of a panel, remembered across reloads under `key`.
// `defaultCollapsed` is called when nothing is stored yet.
function useStoredCollapse(key, defaultCollapsed) {
  const [collapsed, setCollapsed] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? defaultCollapsed() : stored === 'true';
  });
  const store = (next) => {
    localStorage.setItem(key, String(next));
    setCollapsed(next);
  };
  return [collapsed, store];
}

// One bead number: a loading mark until it is known, a dash when it cannot be.
function BeadNumber({ value, loading, title }) {
  if (loading) return <output className="loading-pulse bead-number bead-loading" aria-label="Loading bead counts">···</output>;
  if (value === null) return <span className="bead-number" title={title}>—</span>;
  return <span className="bead-number">{value}</span>;
}

function BeadCount({ view, value }) {
  return <BeadNumber value={value} loading={view.state === 'loading'} title={view.title} />;
}

function BeadCost({ view }) {
  return <BeadNumber value={view.cost === null ? null : formatCost(view.cost)}
    loading={view.state === 'loading' || view.costLoading} title={view.title} />;
}

// All answer from the last refresh of the index, which loading the projects runs, so call only after that.
function loadSessionHealth(setWipSessions, setDuplicates, setUnreadable) {
  fetch('/api/wip').then(jsonBody).then(setWipSessions).catch(console.error);
  fetch('/api/duplicates').then(jsonBody).then(setDuplicates).catch(() => setDuplicates([]));
  fetch('/api/unreadable').then(jsonBody).then(setUnreadable).catch(console.error);
}

// Session ids are UUIDs, so one shared across machines is never coincidence: a
// transcript history was copied. The dashboard credits the copy's sessions to
// the machine that owns them; the copy itself has to be fixed in the mirror.
function MirrorWarning({ duplicates }) {
  if (!duplicates || duplicates.length === 0) return null;
  return (
    <output className="mirror-warning">
      <span className="mirror-warning-tag">MIRROR</span>
      <span className="mirror-warning-body">
        {duplicates.map(d => (
          <span className="mirror-warning-line" key={`${d.machine}/${d.shadowedBy}`}>
            <strong>{d.machine}</strong> holds a copy of {d.sessionCount.toLocaleString()}{' '}
            {d.sessionCount === 1 ? 'session' : 'sessions'} belonging to <strong>{d.shadowedBy}</strong>,
            so its totals are not its own. Remove {d.machine} from your agent-downlink mirror.
          </span>
        ))}
      </span>
    </output>
  );
}

// Not remembered when dismissed, so it is back on the next page load while access is missing.
function AccessSnackbar({ notice, onDismiss }) {
  if (!notice) return null;
  return (
    <output className="snackbar">
      <span className="snackbar-tag">NO ACCESS</span>
      <span className="snackbar-body">
        {notice.message}
        {notice.paths.map(path => <span className="snackbar-path" key={path}>{path}</span>)}
      </span>
      <button type="button" className="snackbar-dismiss" aria-label="Dismiss" onClick={onDismiss}>✕</button>
    </output>
  );
}

function TopBar({ stats, searchQuery, onSearch, wipFilter, onToggleWip, wipCount, timeRange, onClearRange, bead, machines, selectedMachine, onSelectMachine, planUsage }) {
  return (
    <div className="top-bar">
      <span className="top-bar-title">CC-MISSION-CONTROL</span>
      <div className="top-bar-stats">
        <span className="stat-item">
          <span className="stat-label">Projects</span>
          <span className="stat-value green">{figureText(stats, 'projectCount', formatCount)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Sessions</span>
          <span className="stat-value">{figureText(stats, 'sessionCount', formatCount)}</span>
        </span>
        <span className="stat-item money">
          <span className="stat-label">Est. Cost</span>
          <span className="stat-value cost">{figureText(stats, 'totalCost', formatCost)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Time Saved</span>
          <span className="stat-value time">{figureText(stats, 'timeSavedMs', formatDuration)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Multiplier</span>
          <span className="stat-value">{figureText(stats, 'multiplier', n => `${n || '-'}x`)}</span>
        </span>
        {planUsage && (
          <span className="stat-item" title={`Claude plan limits used, as of ${new Date(planUsage.sampledAt).toLocaleString()}`}>
            <span className="stat-label">Plan 5h / 7d</span>
            <span className="stat-value">{formatPercent(planUsage.fiveHour)} / {formatPercent(planUsage.sevenDay)}</span>
          </span>
        )}
        {bead && (
          <span className="stat-item money" title={bead.title}>
            <span className="stat-label">{bead.label}</span>
            <span className="stat-value cost"><BeadCost view={bead} /></span>
          </span>
        )}
      </div>
      <div className="top-bar-controls">
        {(timeRange.from || timeRange.to) && (
          <button type="button" className="timerange-chip" onClick={onClearRange}>
            {timeRange.from} → {timeRange.to} ✕
          </button>
        )}
        {machines.length > 0 && (
          <select className="machine-select" value={selectedMachine || ''} onChange={(e) => onSelectMachine(e.target.value || null)} title="Scope the dashboard to one machine">
            <option value="">All machines</option>
            {machines.map(m => <option key={m.machine} value={m.machine}>{m.machine}</option>)}
          </select>
        )}
        <button
          type="button"
          className={`wip-filter-btn ${wipFilter ? 'active' : ''}`}
          onClick={onToggleWip}
        >
          WIP{wipCount > 0 ? ` (${wipCount})` : ''}
        </button>
        <input
          className="search-input"
          type="text"
          placeholder="Search sessions..."
          value={searchQuery}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
    </div>
  );
}

// `failed` says that the projects could not be loaded for the selected machine, so the
// counts in `projects` are not its own.
function Sidebar({ projects, failed, selectedProject, onSelect, activeSessions, wipCounts }) {
  const activeProjects = new Set(activeSessions.map(s => s.cwd));

  const totalSessions = projects.reduce((sum, p) => sum + p.sessionCount, 0);

  return (
    <div className="sidebar">
      <div className="sidebar-header">Projects</div>
      <div
        className={`project-item all-projects ${selectedProject === '__all__' ? 'active' : ''}`}
        {...clickableProps(() => onSelect('__all__'))}
      >
        <span className="project-dot" style={{background: 'var(--green)'}}></span>
        <span className="project-name" style={{fontWeight: 600}}>All Projects</span>
        <span className="project-count">{failed ? '—' : totalSessions}</span>
      </div>
      <div className="sidebar-divider"></div>
      {projects.map(p => {
        let dotClass = '';
        if (activeProjects.has(p.localPath)) dotClass = 'active';
        else if (p.sessionCount > 0) dotClass = 'has-sessions';
        const wip = wipCounts[p.key] || 0;

        return (
          <div
            key={p.key}
            className={`project-item ${selectedProject === p.key ? 'active' : ''}`}
            {...clickableProps(() => onSelect(p.key))}
          >
            <span className={`project-dot ${dotClass}`}></span>
            <span className="project-name">{p.name}</span>
            <span className="project-count">
              {failed ? '—' : p.sessionCount}{wip > 0 ? <span className="wip-count"> ({wip} WIP)</span> : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Rollup({ aggregate, bead, machines }) {
  const [collapsed, setCollapsed] = useStoredCollapse('rollupCollapsed',
    () => window.matchMedia('(max-height: 820px), (max-width: 1100px)').matches);

  if (!aggregate) return null;

  const models = Object.entries(aggregate.tokensByModel || {});
  const subModels = Object.entries(aggregate.subagentTokensByModel || {});
  const subCountByModel = aggregate.subagentCountByModel || {};
  const totalTokens = models.reduce((sum, [, m]) => sum + m.input + m.output + m.cacheRead + m.cacheWrite, 0);
  const totalSubTokens = subModels.reduce((sum, [, m]) => sum + m.input + m.output + m.cacheRead + m.cacheWrite, 0);
  const totalSubCost = subModels.reduce((sum, [, m]) => sum + m.cost, 0);

  return (
    <>
      <div className="rollup-toggle" {...clickableProps(() => setCollapsed(!collapsed))}>
        <span className={`rollup-toggle-arrow ${collapsed ? 'collapsed' : ''}`}>▼</span>
        <span>ROLLUP</span>
        {collapsed && (
          <span className="rollup-digest">
            {aggregate.error ? '—' : formatTokens(totalTokens)} tok · {figureText(aggregate, 'totalSubagentCount', formatCount)} subs
            {bead && (
              <>
                {' · beads '}<BeadCount view={bead} value={bead.state === 'ready' ? `${bead.closed}/${bead.created}` : null} />
                {' · $/bead '}<BeadCost view={bead} />
              </>
            )}
            {' · '}{figureText(aggregate, 'totalDurationMs', formatDuration)}
          </span>
        )}
      </div>
      {!collapsed && (
        <div className="rollup">
        <div className="rollup-section">
          <div className="rollup-title">Tokens by Model</div>
          <div className="rollup-list">
            {aggregate.error && '—'}
            {models.map(([model, tokens]) => {
              const modelTotal = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
              const pct = totalTokens > 0 ? (modelTotal / totalTokens * 100) : 0;
              return (
                <div className="model-bar" key={model}>
                  <div className="model-bar-track">
                    <div className="model-bar-fill" style={{ width: Math.max(pct, 1) + '%' }}></div>
                  </div>
                  <span className="model-bar-label">
                    <span className="model-name">{shortModel(model)}</span> {formatTokens(modelTotal)} ({pct.toFixed(0)}%) <span className="rollup-value cost">{formatCost(tokens.cost)}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        {aggregate.totalSubagentCount > 0 && (
          <div className="rollup-section">
            <div className="rollup-title">Subagents</div>
            <div className="subagent-summary">
              {aggregate.totalSubagentCount} subagent{aggregate.totalSubagentCount !== 1 ? 's' : ''} · {formatTokens(totalSubTokens)} tokens · {formatCost(totalSubCost)}
            </div>
            <div className="rollup-list">
              {subModels.map(([model, tokens]) => {
                const modelTotal = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
                const count = subCountByModel[model] || 0;
                return (
                  <div className="subagent-model-row" key={model}>
                    <span className="model-name">{shortModel(model)}</span> {count} subagent{count !== 1 ? 's' : ''} · {formatTokens(modelTotal)} · <span className="rollup-value cost">{formatCost(tokens.cost)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {bead && (
          <div className="rollup-section">
            <div className="rollup-title">Beads</div>
            <div><span className="rollup-label">Closed</span> <span className="rollup-value"><BeadCount view={bead} value={bead.closed} /></span></div>
            <div><span className="rollup-label">Created</span> <span className="rollup-value"><BeadCount view={bead} value={bead.created} /></span></div>
            <div><span className="rollup-label">{bead.label.toLowerCase()}</span> <span className="rollup-value cost"><BeadCost view={bead} /></span></div>
          </div>
        )}
        <div className="rollup-section">
          <div className="rollup-title">Totals</div>
          <div><span className="rollup-label">Input</span> <span className="rollup-value">{figureText(aggregate, 'totalInputTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Output</span> <span className="rollup-value">{figureText(aggregate, 'totalOutputTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Cache Read</span> <span className="rollup-value">{figureText(aggregate, 'totalCacheReadTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Cache Write</span> <span className="rollup-value">{figureText(aggregate, 'totalCacheWriteTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Tool Calls</span> <span className="rollup-value">{figureText(aggregate, 'totalToolCalls', formatCount)}</span></div>
        </div>
        <div className="rollup-section">
          <div className="rollup-title">Time</div>
          <div><span className="rollup-label">Claude Time</span> <span className="rollup-value time">{figureText(aggregate, 'totalDurationMs', formatDuration)}</span></div>
          <div><span className="rollup-label">Est. Manual</span> <span className="rollup-value cost">{figureText(aggregate, 'totalDurationMs', ms => formatDuration(ms * 8))}</span></div>
          <div><span className="rollup-label">Time Saved</span> <span className="rollup-value green">{figureText(aggregate, 'timeSavedMs', formatDuration)}</span></div>
        </div>
        {machines.length > 0 && (
          <div className="rollup-section">
            <div className="rollup-title">By Machine</div>
            {machines.map(m => (
              <div key={m.machine}>
                <span className="rollup-label">{m.machine}</span>{' '}
                <span className="rollup-value">{m.sessionCount} sess</span> · {formatTokens(m.aggregate.totalInputTokens + m.aggregate.totalOutputTokens + m.aggregate.totalCacheReadTokens + m.aggregate.totalCacheWriteTokens)} · {m.aggregate.totalSubagentCount} subs · <span className="rollup-value cost">{formatCost(m.aggregate.totalCost)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      )}
    </>
  );
}

function BottomBar({ activeSessions }) {
  return (
    <div className="bottom-bar">
      <span>
        {activeSessions.length > 0 ? (
          <span className="active-indicator">
            ● ACTIVE: {activeSessions.map(s =>
              `${s.cwd.split('/').pop()} (pid:${s.pid})`
            ).join(' | ')}
          </span>
        ) : (
          <span>No active sessions</span>
        )}
      </span>
      <span>CC-MISSION-CONTROL v0.1.0</span>
    </div>
  );
}

// '' when no window is set, else a from/to query fragment prefixed with sep ('?' or '&')
function rangeQuery(timeRange, sep) {
  const parts = [];
  if (timeRange.from) parts.push(`from=${encodeURIComponent(timeRange.from)}`);
  if (timeRange.to) parts.push(`to=${encodeURIComponent(timeRange.to)}`);
  return sep + parts.join('&');
}

// Summarizes the current view and folds the sessions table beneath it.
function ContentHeader({ title, figures, tableShown, onToggleTable }) {
  return (
    <div className="content-header" {...clickableProps(onToggleTable)} aria-expanded={tableShown}>
      <span className="content-title">
        <span className={`charts-toggle-arrow ${tableShown ? '' : 'collapsed'}`}>▼</span>
        <span>{title}</span>
      </span>
      <div className="content-stats">
        <span>Sessions: <strong>{figureText(figures, 'sessionCount', formatCount)}</strong></span>
        <span>Cost: <strong style={{color: 'var(--amber)'}}>{figureText(figures, 'totalCost', formatCost)}</strong></span>
        <span>Time: <strong style={{color: 'var(--blue)'}}>{figureText(figures, 'totalDurationMs', formatDuration)}</strong></span>
      </div>
    </div>
  );
}

function App() {
  const [projects, setProjects] = useState([]);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [selectedProject, setSelectedProject] = useState(null);
  const [stats, setStats] = useState({});
  const [usage, setUsage] = useState({ unit: 'day', points: [], days: [] });
  const [monthlyStats, setMonthlyStats] = useState([]);
  const [activeSessions, setActiveSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchText, setSearchText] = useState(''); // searchQuery, once typing pauses
  const [sortField, setSortField] = useState('firstTimestamp');
  const [sortDir, setSortDir] = useState('desc');
  const [wipFilter, setWipFilter] = useState(false);
  const [wipSessions, setWipSessions] = useState({});
  const [timeRange, setTimeRange] = useState({ from: null, to: null });
  const [beadsStats, setBeadsStats] = useState(null);
  const [globalBeads, setGlobalBeads] = useState(null);
  // Spend behind $/Bead: null until it arrives for the current selection, NaN if it failed
  const [spend, setSpend] = useState(null);
  const [projectSpend, setProjectSpend] = useState(null);
  const [localSpend, setLocalSpend] = useState(null);
  const [localProjectSpend, setLocalProjectSpend] = useState(null);
  const [projectStats, setProjectStats] = useState(null);
  const [selectedMachine, setSelectedMachine] = useState(null);
  const [machines, setMachines] = useState([]);
  const [duplicates, setDuplicates] = useState([]);
  const [unreadable, setUnreadable] = useState([]);
  const [dismissedPaths, setDismissedPaths] = useState([]);
  const [planUsage, setPlanUsage] = useState(null);
  const [sessionsCollapsed, setSessionsCollapsed] = useStoredCollapse('sessionsCollapsed', () => true);
  const [filterShowsSessions, setFilterShowsSessions] = useState(false);

  // Searching or filtering shows the table without changing the stored choice.
  const sessionsShown = !sessionsCollapsed || filterShowsSessions;
  const applyFilters = (query, wip) => {
    setSearchQuery(query);
    setWipFilter(wip);
    setFilterShowsSessions(query.trim() !== '' || wip);
  };
  const tableToggle = {
    tableShown: sessionsShown,
    onToggleTable: () => {
      setSessionsCollapsed(sessionsShown);
      setFilterShowsSessions(false);
    },
  };

  const localMachine = stats.localMachine ?? null;

  // One query-string builder so every fetch carries the same scope
  const scopeQS = (sep, { project = true, machine = true, range = true } = {}) => {
    // The server draws day and month boundaries in the viewer's time zone
    const parts = [`tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`];
    if (project && selectedProject && selectedProject !== '__all__') parts.push(`project=${encodeURIComponent(selectedProject)}`);
    if (machine && selectedMachine) parts.push(`machine=${encodeURIComponent(selectedMachine)}`);
    if (range) {
      const rangePart = rangeQuery(timeRange, '');
      if (rangePart) parts.push(rangePart);
    }
    return parts.length ? sep + parts.join('&') : '';
  };

  // Load projects on mount and when the machine scope changes
  useEffect(() => {
    const loads = selectionLoads();
    loads.load(
      fetch(`/api/projects${scopeQS('?', { project: false, range: false })}`)
        .then(jsonBody),
      data => {
        setProjects(data);
        setProjectsFailed(false);
        setLoading(false);
        setSelectedProject(prev => prev && data.some(p => p.key === prev) ? prev : '__all__');
        loadSessionHealth(setWipSessions, setDuplicates, setUnreadable);
      },
      err => {
        console.error('Failed to load projects:', err);
        setProjectsFailed(true);
        setLoading(false);
      });
    return loads.end;
  }, [selectedMachine]);

  // Poll active sessions
  useEffect(() => {
    const poll = setInterval(() => {
      fetch('/api/active').then(jsonBody).then(setActiveSessions).catch(() => {});
    }, 5000);
    fetch('/api/active').then(jsonBody).then(setActiveSessions).catch(() => {});

    return () => clearInterval(poll);
  }, []);

  // Clear time range on Esc (ignored inside inputs/textareas, and when no window is set)
  useEffect(() => {
    const h = (e) => {
      if (e.key !== 'Escape') return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      setTimeRange(r => (r.from || r.to) ? { from: null, to: null } : r);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // Load stats + chart data when project or time range changes
  useEffect(() => {
    if (!selectedProject) return;
    const loads = selectionLoads();
    const load = (url, onData, onFailed) => loads.load(
      fetch(url)
        .then(jsonBody),
      onData, onFailed);

    const loadStats = (url, setData, setCost) => load(url,
      data => { setData(data); setCost(data.totalCost ?? Number.NaN); },
      err => {
        console.error(err);
        setData(failedFigures);
        setCost(Number.NaN);
      });

    const loadChart = (url, setData) => load(url, setData, err => {
      console.error(err);
      setData({ error: true });
    });

    setSpend(null);
    setProjectSpend(null);
    setBeadsStats(null);
    setGlobalBeads(null);
    loadStats(`/api/stats${scopeQS('?', { project: false })}`, setStats, setSpend);

    // Fetch project-scoped, windowed stats for the project view's Rollup + header
    // (currentProject.aggregate is computed once at scan time and ignores the time window)
    setProjectStats(null);
    if (selectedProject !== '__all__') loadStats(`/api/stats${scopeQS('?')}`, setProjectStats, setProjectSpend);
    loadChart(`/api/usage-stats${scopeQS('?')}`, setUsage);
    loadChart(`/api/monthly-stats${scopeQS('?')}`, setMonthlyStats);
    load(`/api/machines${scopeQS('?', { machine: false })}`, setMachines, () => setMachines([]));
    load(`/api/beads${scopeQS('?', { machine: false })}`, setBeadsStats, () => setBeadsStats({ error: true }));
    load(`/api/beads${scopeQS('?', { project: false, machine: false })}`, setGlobalBeads, () => setGlobalBeads({ error: true }));
    load('/api/plan-usage', setPlanUsage, () => setPlanUsage(null));

    return loads.end;
  }, [selectedProject, selectedMachine, timeRange.from, timeRange.to]);

  // Local-machine spend: separate effect so its dependency on localMachine
  // (known once the main effect's /api/stats fetch resolves) doesn't re-run
  // the fetches above.
  useEffect(() => {
    const loads = selectionLoads();
    const load = (url, setCost) => loads.load(
      fetch(url)
        .then(jsonBody),
      data => setCost(data.totalCost ?? Number.NaN),
      err => {
        console.error(err);
        setCost(Number.NaN);
      });

    setLocalSpend(null);
    setLocalProjectSpend(null);
    if (localMachine) {
      load(`/api/stats?machine=${encodeURIComponent(localMachine)}${scopeQS('&', { project: false, machine: false })}`, setLocalSpend);
      load(`/api/stats?machine=${encodeURIComponent(localMachine)}${scopeQS('&', { machine: false })}`, setLocalProjectSpend);
    }
    return loads.end;
  }, [localMachine, selectedProject, timeRange.from, timeRange.to]);

  // Search once typing pauses; clearing the box takes effect at once
  useEffect(() => {
    const text = searchQuery.trim();
    if (!text) {
      setSearchText('');
      return;
    }
    const timeout = setTimeout(() => setSearchText(text), 300);
    return () => clearTimeout(timeout);
  }, [searchQuery]);

  // The rows the session table asks for. A search covers every project.
  const sessionsQuery = [
    scopeQS('', { project: !searchText }),
    searchText && `q=${encodeURIComponent(searchText)}`,
    wipFilter && 'status=wip',
    `sort=${sortField}`,
    `dir=${sortDir}`,
  ].filter(Boolean).join('&');

  const handleSort = useCallback((field, dir) => {
    setSortField(field);
    setSortDir(dir);
  }, []);

  const handleStatusChange = useCallback(({ sessionId, projectKey = null, machine = null }, status) => {
    setWipSessions(prev => {
      const next = { ...prev };
      if (status === 'wip') {
        next[sessionId] = { status, updatedAt: new Date().toISOString(), projectKey, machine };
      } else {
        delete next[sessionId];
      }
      return next;
    });
  }, []);

  const wipCounts = wipCountsByProject(wipSessions, selectedMachine);
  const totalWipCount = Object.keys(wipSessions).length;

  const currentProject = projects.find(p => p.key === selectedProject);

  if (loading) {
    return (
      <div className="loading">
        <span className="loading-pulse">SCANNING PROJECTS...</span>
      </div>
    );
  }

  const localPaths = Object.fromEntries(projects.map(p => [p.key, p.localPath]));

  const anyBeads = projects.some(p => p.hasBeads);
  const topBead = beadView({ expected: anyBeads, beads: globalBeads, spend, localSpend, machines });

  const tableProps = {
    sortField, sortDir, onSort: handleSort,
    localMachine, showMachine: machines.length > 0,
    // Search results span projects, so the folder comes from the row, not the selected project
    localPathFor: (s) => localPaths[s.projectKey],
  };

  let content;
  if (selectedProject === '__all__') {
    content = (
      <>
        <ContentHeader title="All Projects" figures={stats} {...tableToggle} />
        {sessionsShown && <SessionsPane query={sessionsQuery} onStatusChange={handleStatusChange}
          tableProps={{ ...tableProps, showProject: true, onSelectProject: setSelectedProject }} />}
        <Rollup aggregate={stats} machines={machines}
          bead={beadView({ expected: anyBeads, beads: beadsStats, spend, localSpend, machines })} />
      </>
    );
  } else if (currentProject) {
    // projectStats is the windowed /api/stats?project=... aggregate; fall back to
    // the static (un-windowed) currentProject.aggregate only while it's loading,
    // to avoid a blank flash. After a failed load of the projects it may be another machine's.
    const figures = projectStats || (projectsFailed ? failedFigures(null) : currentProject.aggregate);
    content = (
      <>
        <ContentHeader title={currentProject.name} figures={figures} {...tableToggle} />
        {sessionsShown && <SessionsPane query={sessionsQuery} onStatusChange={handleStatusChange}
          tableProps={tableProps} />}
        <Rollup aggregate={figures} machines={machines}
          bead={beadView({ expected: currentProject.hasBeads, beads: beadsStats,
            spend: projectSpend, localSpend: localProjectSpend, machines })} />
      </>
    );
  } else {
    content = <div className="empty-state">Select a project</div>;
  }

  return (
    <>
      <TopBar stats={stats} searchQuery={searchQuery} onSearch={(q) => applyFilters(q, wipFilter)}
        wipFilter={wipFilter} onToggleWip={() => applyFilters(searchQuery, !wipFilter)} wipCount={totalWipCount}
        timeRange={timeRange} onClearRange={() => setTimeRange(r => (r.from || r.to) ? { from: null, to: null } : r)} bead={topBead}
        machines={machines} selectedMachine={selectedMachine} onSelectMachine={setSelectedMachine}
        planUsage={planUsage} />
      <MirrorWarning duplicates={duplicates} />
      <div className="main-layout">
        <Sidebar
          projects={projects}
          failed={projectsFailed}
          selectedProject={selectedProject}
          onSelect={setSelectedProject}
          activeSessions={activeSessions}
          wipCounts={wipCounts}
        />
        <div className="content">
          <ChartsPanel usage={usage} monthlyStats={monthlyStats} fill={!sessionsShown}
            onSelectRange={(from, to) => setTimeRange({ from, to })} />
          {content}
        </div>
      </div>
      <BottomBar activeSessions={activeSessions} />
      <AccessSnackbar notice={accessNotice(unreadable, dismissedPaths)}
        onDismiss={() => setDismissedPaths(unreadable)} />
    </>
  );
}

// Mount
const root = createRoot(document.getElementById('root'));
root.render(<App />);
