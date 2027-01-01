// The rows of the session table, loaded a page at a time for one query, the text
// of their measured cells, and the WIP counts beside the projects.

// `fetchPage(queryString, offset)` resolves to { total, rows }. `onChange` gets
// { rows, total, loading, error } after every change; total is null until known.
export function createSessionList({ fetchPage, onChange }) {
  let query = null;
  let state = null; // null when no query is shown
  let awaited = null; // the request whose answer is still wanted

  function change(changes) {
    state = { ...state, ...changes };
    onChange(state);
  }

  function requestPage() {
    const request = fetchPage(query, state.rows.length);
    awaited = request;
    change({ loading: true, error: null });
    request.then(
      ({ total, rows }) => {
        if (awaited === request) change({ rows: [...state.rows, ...rows], total, loading: false });
      },
      (error) => {
        if (awaited === request) change({ loading: false, error });
      }
    );
  }

  return {
    // Starts again from the first page
    show(queryString) {
      query = queryString;
      state = { rows: [], total: null };
      requestPage();
    },

    // Also tries a failed page again
    loadMore() {
      if (!state || state.loading || state.rows.length === state.total) return;
      requestPage();
    },

    update(sessionId, changes) {
      if (!state) return;
      change({ rows: state.rows.map(r => (r.sessionId === sessionId ? { ...r, ...changes } : r)) });
    },

    close() {
      state = null;
      awaited = null;
    },
  };
}

// A session known only from history.jsonl has no measurements; its cells stay
// empty, so they do not read as a measured zero.
export function measuredText(value, format) {
  return value === undefined ? '' : format(value);
}

// `wipSessions` is the /api/wip response, null when it could not be loaded. A session
// whose project is unknown counts nowhere; a null machine counts every machine.
export function wipCountsByProject(wipSessions, machine) {
  const counts = {};
  for (const session of Object.values(wipSessions ?? {})) {
    if (session.projectKey === null) continue;
    if (machine !== null && session.machine !== machine) continue;
    counts[session.projectKey] = (counts[session.projectKey] ?? 0) + 1;
  }
  return counts;
}

// What follows "WIP" on the filter button. Unknown marks get a dash, since no number
// there says that nothing is marked.
export function wipTotalText(wipSessions) {
  if (wipSessions === null) return ' (—)';
  const total = Object.keys(wipSessions).length;
  return total > 0 ? ` (${total})` : '';
}
