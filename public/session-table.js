import { useState, useEffect, useRef } from "react";
import { COLUMNS } from "./session-columns.js";

// Placed after the last row; calls onNear once that is about to scroll into view.
function ListEnd({ onNear }) {
  const ref = useRef(null);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) onNear(); },
      { root: ref.current.closest('.session-table-container'), rootMargin: '0px 0px 600px 0px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return <div className="session-list-end" ref={ref}></div>;
}

export function LoadError({ message, onRetry }) {
  return (
    <div className="session-load-error" role="alert">
      <span>{message}</span>
      <button type="button" onClick={onRetry}>Retry</button>
    </div>
  );
}

export function SessionTable({ list, sortField, sortDir, onSort, onStatusChange, onSummaryEdit, showProject, showMachine, onSelectProject, localMachine, localPathFor }) {
  const [restoring, setRestoring] = useState(null);
  const [restoreMsg, setRestoreMsg] = useState(null);
  const [copied, setCopied] = useState(null);

  const handleSort = (field) => {
    if (sortField === field) {
      onSort(field, sortDir === 'asc' ? 'desc' : 'asc');
    } else {
      onSort(field, 'desc');
    }
  };

  const handleRestore = (sessionId, cwd) => {
    if (!sessionId || !cwd) return;
    setRestoring(sessionId);
    setRestoreMsg(null);
    fetch(`/api/restore/${sessionId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd })
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          setRestoreMsg({ sessionId, type: 'error', text: data.error });
        } else if (data.partial && data.resumeCommand) {
          setRestoreMsg({ sessionId, type: 'partial', text: data.resumeCommand });
        }
        setTimeout(() => setRestoring(null), 2000);
      })
      .catch(() => {
        setRestoreMsg({ sessionId, type: 'error', text: 'Network error launching terminal' });
        setRestoring(null);
      });
  };

  const handleCopyId = (sessionId) => {
    navigator.clipboard.writeText(sessionId).then(() => {
      setCopied(sessionId);
      setTimeout(() => setCopied(null), 1500);
    }).catch(console.error);
  };

  const arrow = (field) => {
    if (sortField !== field) return '';
    return sortDir === 'asc' ? ' ▲' : ' ▼';
  };

  const columns = COLUMNS.filter(c => (c.key !== 'project' || showProject) && (c.key !== 'machine' || showMachine));

  const ctx = {
    onStatusChange, onSummaryEdit, onSelectProject,
    restoring, restoreMsg, copied,
    setRestoreMsg, handleRestore, handleCopyId,
    localMachine, localPathFor
  };

  let end = null;
  if (list.loading) {
    end = <div className="session-list-loading"><span className="loading-pulse">Loading more sessions...</span></div>;
  } else if (list.error) {
    end = <LoadError message="More sessions could not be loaded" onRetry={list.loadMore} />;
  } else if (list.rows.length < list.total) {
    end = <ListEnd onNear={list.loadMore} />;
  }

  return (
    <div className="session-table-container">
      <table className="session-table">
        <thead>
          <tr>
            {columns.map(c => (
              <th
                key={c.key}
                className={`${c.className} prio-${c.prio}`}
                onClick={c.sortField ? () => handleSort(c.sortField) : undefined}
              >
                {c.label}{c.sortField ? arrow(c.sortField) : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.rows.map((s, i) => (
            <tr key={`${s.sessionId}-${i}`}>
              {columns.map(c => (
                <td key={c.key} className={`${c.className} prio-${c.prio}`} title={c.title ? c.title(s) : undefined}>
                  {c.render(s, ctx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {end}
    </div>
  );
}
