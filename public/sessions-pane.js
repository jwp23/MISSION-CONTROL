import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { jsonBody } from "./json-body.mjs";
import { createSessionList } from "./session-list.mjs";
import { LoadError, SessionTable } from "./session-table.js";

async function fetchSessionPage(query, offset) {
  const response = await fetch(`/api/sessions?${query}&offset=${offset}`);
  return jsonBody(response);
}

// The rows for `query`, starting again from the first page whenever it changes.
// Layout effects, so rows of the previous query are never painted under the new one.
function useSessionList(query) {
  const [state, setState] = useState({ rows: [], total: null, loading: true, error: null });
  const list = useRef(null);
  useLayoutEffect(() => {
    list.current = createSessionList({ fetchPage: fetchSessionPage, onChange: setState });
    return () => list.current.close();
  }, []);
  useLayoutEffect(() => { list.current.show(query); }, [query]);
  useEffect(() => { if (state.error) console.error('Failed to load sessions:', state.error); }, [state.error]);
  return {
    ...state,
    loadMore: () => list.current.loadMore(),
    update: (sessionId, changes) => list.current.update(sessionId, changes),
  };
}

// Mounted only while the table is shown, so a folded table requests and holds no rows.
// `onSave(session, field, value, onSaved)` sends a change to the server.
export function SessionsPane({ query, onSave, onStatusSaved, tableProps }) {
  const list = useSessionList(query);

  const handleStatusChange = (session, status) => onSave(session, 'status', status, () => {
    list.update(session.sessionId, { status });
    onStatusSaved(session, status);
  });

  const handleSummaryEdit = (session, summary) => onSave(session, 'summary', summary,
    () => list.update(session.sessionId, { summary }));

  let table;
  if (list.rows.length > 0) {
    table = <SessionTable list={list} {...tableProps}
      onStatusChange={handleStatusChange} onSummaryEdit={handleSummaryEdit} />;
  } else if (list.loading) {
    table = <div className="loading"><span className="loading-pulse">Loading sessions...</span></div>;
  } else if (list.error) {
    table = <LoadError message="Sessions could not be loaded" onRetry={list.loadMore} />;
  } else {
    table = <div className="empty-state">No sessions found</div>;
  }
  return <div className="sessions-pane">{table}</div>;
}
