import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { accessNotice } from "./access-notice.mjs";
import { beadView } from "./bead-view.mjs";
import { jsonBody } from "./json-body.mjs";
import { failedFigures, selectionLoads } from "./selection-figures.mjs";
import { wipCountsByProject, wipTotalText } from "./session-list.mjs";
import { ChartsPanel } from "./charts-panel.js";
import { SessionsPane } from "./sessions-pane.js";
import { useSessionSaves } from "./use-session-saves.js";
import { useStoredCollapse } from "./use-stored-collapse.js";
import { Rollup } from "./rollup.js";
import { TopBar } from "./top-bar.js";
import { Sidebar } from "./sidebar.js";
import { BottomBar } from "./bottom-bar.js";
import { MirrorWarning } from "./mirror-warning.js";
import { AccessSnackbar } from "./access-snackbar.js";
import { SaveFailureSnackbar } from "./save-failure-snackbar.js";
import { ContentHeader } from "./content-header.js";

// All answer from the last refresh of the index, which loading the projects runs, so call only
// once that has ended. A refresh that failed leaves what was known before, or errors.
function loadSessionHealth(loads, setWipSessions, setDuplicates, setUnreadable) {
  loads.load(fetch('/api/wip').then(jsonBody), setWipSessions, err => {
    console.error('Failed to load WIP marks:', err);
    setWipSessions(null);
  });
  loads.load(fetch('/api/duplicates').then(jsonBody), setDuplicates, () => setDuplicates([]));
  loads.load(fetch('/api/unreadable').then(jsonBody), setUnreadable, console.error);
}

// '' when no window is set, else a from/to query fragment prefixed with sep ('?' or '&')
function rangeQuery(timeRange, sep) {
  const parts = [];
  if (timeRange.from) parts.push(`from=${encodeURIComponent(timeRange.from)}`);
  if (timeRange.to) parts.push(`to=${encodeURIComponent(timeRange.to)}`);
  return sep + parts.join('&');
}

function App() {
  const [projects, setProjects] = useState([]);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [selectedProject, setSelectedProject] = useState(null);
  const [stats, setStats] = useState({});
  const [usage, setUsage] = useState({ unit: 'day', points: [], days: [] });
  const [monthlyStats, setMonthlyStats] = useState([]);
  const [activeSessions, setActiveSessions] = useState([]); // null when they could not be loaded
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchText, setSearchText] = useState(''); // searchQuery, once typing pauses
  const [sortField, setSortField] = useState('firstTimestamp');
  const [sortDir, setSortDir] = useState('desc');
  const [wipFilter, setWipFilter] = useState(false);
  const [wipSessions, setWipSessions] = useState({}); // null when they could not be loaded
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
  const sessionSaves = useSessionSaves();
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
        loadSessionHealth(loads, setWipSessions, setDuplicates, setUnreadable);
      },
      err => {
        console.error('Failed to load projects:', err);
        setProjectsFailed(true);
        setLoading(false);
        // The figures are loaded only for a selection, and say for themselves whether that failed
        setSelectedProject(prev => prev ?? '__all__');
        loadSessionHealth(loads, setWipSessions, setDuplicates, setUnreadable);
      });
    return loads.end;
  }, [selectedMachine]);

  // Poll active sessions
  useEffect(() => {
    const loadActive = () => {
      fetch('/api/active').then(jsonBody).then(setActiveSessions).catch(() => setActiveSessions(null));
    };
    const poll = setInterval(loadActive, 5000);
    loadActive();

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

  const handleStatusSaved = useCallback(({ sessionId, projectKey = null, machine = null }, status) => {
    setWipSessions(prev => {
      if (prev === null) return null; // one mark says nothing of the others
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
        {sessionsShown && <SessionsPane query={sessionsQuery} onSave={sessionSaves.save} onStatusSaved={handleStatusSaved}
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
        {sessionsShown && <SessionsPane query={sessionsQuery} onSave={sessionSaves.save} onStatusSaved={handleStatusSaved}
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
        wipFilter={wipFilter} onToggleWip={() => applyFilters(searchQuery, !wipFilter)} wipTotal={wipTotalText(wipSessions)}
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
          wipFailed={wipSessions === null}
        />
        <div className="content">
          <ChartsPanel usage={usage} monthlyStats={monthlyStats} fill={!sessionsShown}
            onSelectRange={(from, to) => setTimeRange({ from, to })} />
          {content}
        </div>
      </div>
      <BottomBar activeSessions={activeSessions} />
      <div className="snackbars">
        <SaveFailureSnackbar failures={sessionSaves.failures} onDismiss={sessionSaves.dismiss} />
        <AccessSnackbar notice={accessNotice(unreadable, dismissedPaths)}
          onDismiss={() => setDismissedPaths(unreadable)} />
      </div>
    </>
  );
}

// Mount
const root = createRoot(document.getElementById('root'));
root.render(<App />);
