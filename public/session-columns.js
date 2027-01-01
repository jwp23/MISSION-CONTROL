import { useState, useLayoutEffect, useRef } from "react";
import { clickableProps } from "./clickable-props.mjs";
import { formatCost, formatDate, formatDuration, formatTokens } from "./format.mjs";
import { shortModel } from "./model-series.mjs";
import { measuredText } from "./session-list.mjs";

function StatusDot({ sessionId, status, onChange }) {
  const handleClick = (e) => {
    e.stopPropagation();
    // Cycle: null -> wip -> complete -> null
    let next;
    if (!status) next = 'wip';
    else if (status === 'wip') next = 'complete';
    else next = null;
    fetch(`/api/sessions/${sessionId}/status`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next })
    })
      .then(r => r.json())
      .then(() => onChange(next))
      .catch(console.error);
  };

  const APPEARANCE = {
    wip: { cls: 'status-dot wip', title: 'WIP — click to mark complete' },
    complete: { cls: 'status-dot complete', title: 'Complete — click to clear' },
  };
  const { cls, title } = APPEARANCE[status] || { cls: 'status-dot', title: 'Click to mark WIP' };
  const label = status === 'complete' ? '\u2713' : '';

  return (
    <span className={cls} {...clickableProps(handleClick)} title={title}>{label}</span>
  );
}

function EditableSummary({ sessionId, sessionName, summary, source, onSave }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(summary || '');
  const inputRef = useRef(null);

  // Double-clicking to edit should leave the cursor in the field
  useLayoutEffect(() => {
    if (editing) inputRef.current.focus();
  }, [editing]);

  const handleSave = () => {
    setEditing(false);
    if (value !== (summary || '')) {
      onSave(sessionId, value);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="summary-edit-input"
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={handleSave}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleSave();
          if (e.key === 'Escape') {
            setValue(summary || '');
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <span
      className="summary-text"
      onDoubleClick={() => { setValue(summary || ''); setEditing(true); }}
      title={sessionName ? `${sessionName}\n\nDouble-click to edit summary` : 'Double-click to edit'}
    >
      {source === 'cowork' && <span className="source-pill">COWORK</span>}
      {sessionName && <span className="summary-name">{sessionName}</span>}
      {sessionName && summary && <span className="summary-sep"> · </span>}
      {summary || (sessionName ? '' : '(no summary)')}
    </span>
  );
}

export const COLUMNS = [
  {
    key: 'status', label: '', className: 'col-status', prio: 1, sortField: null,
    render: (s, ctx) => (
      s.sessionId && <StatusDot sessionId={s.sessionId} status={s.status} onChange={(status) => ctx.onStatusChange(s, status)} />
    )
  },
  {
    key: 'created', label: 'Created', className: 'col-date', prio: 1, sortField: 'firstTimestamp',
    render: (s) => formatDate(s.firstTimestamp),
    title: (s) => s.firstTimestamp ? new Date(s.firstTimestamp).toLocaleString() : undefined
  },
  {
    key: 'lastActive', label: 'Last Active', className: 'col-date', prio: 3, sortField: 'lastTimestamp',
    render: (s) => formatDate(s.lastTimestamp),
    title: (s) => s.lastTimestamp ? new Date(s.lastTimestamp).toLocaleString() : undefined
  },
  {
    key: 'sessionid', label: '', className: 'col-sessionid', prio: 2, sortField: null,
    render: (s, ctx) => (
      s.sessionId && (
        <button
          type="button"
          className={`sessionid-btn ${s.sessionName ? 'named' : ''} ${ctx.copied === s.sessionId ? 'copied' : ''}`}
          onClick={(e) => { e.stopPropagation(); ctx.handleCopyId(s.sessionId); }}
          title={s.sessionName ? `${s.sessionName}\n${s.sessionId}` : s.sessionId}
        >
          {ctx.copied === s.sessionId ? 'copied' : 'sessionid'}
        </button>
      )
    )
  },
  {
    key: 'actions', label: '', className: 'col-actions', prio: 1, sortField: null,
    render: (s, ctx) => (
      s.sessionId && (() => {
        const msg = ctx.restoreMsg?.sessionId === s.sessionId ? ctx.restoreMsg : null;
        const isRestoring = ctx.restoring === s.sessionId;

        if (msg?.type === 'error') {
          return <button type="button" className="restore-btn restore-error-btn"
            title={msg.text}
            onClick={(e) => { e.stopPropagation(); ctx.setRestoreMsg(null); }}
          >Error</button>;
        }

        if (msg?.type === 'partial') {
          return <button type="button" className={`restore-btn restore-copy-btn${msg.copied ? ' copied' : ''}`}
            title={`Click to copy: ${msg.text}`}
            onClick={(e) => {
              e.stopPropagation();
              navigator.clipboard.writeText(msg.text).then(() => {
                ctx.setRestoreMsg({ ...msg, copied: true });
                setTimeout(() => ctx.setRestoreMsg(null), 2000);
              }).catch(console.error);
            }}
          >{msg.copied ? 'Copied!' : 'Copy Cmd'}</button>;
        }

        const localPath = ctx.localPathFor(s);
        const isLocal = s.machine === null || s.machine === ctx.localMachine;
        // Cowork ran inside the Desktop app's VM; there is nothing to resume in a terminal
        if (!isLocal || !localPath || s.source === 'cowork') return null;
        return <button
          type="button"
          className={`restore-btn ${isRestoring ? 'restoring' : ''}`}
          onClick={(e) => { e.stopPropagation(); ctx.handleRestore(s.sessionId, localPath); }}
          title={`Resume session\n${s.sessionId}`}
          disabled={isRestoring}
        >{isRestoring ? '...' : 'Launch'}</button>;
      })()
    )
  },
  {
    key: 'project', label: 'Project', className: 'col-project', prio: 1, sortField: 'projectName',
    // A session known only from history.jsonl has no project to select
    render: (s, ctx) => s.projectKey ? (
      <span className={`project-link ${s.projectName?.includes('/') ? 'is-path' : ''}`} {...clickableProps((e) => { e.stopPropagation(); ctx.onSelectProject?.(s.projectKey); })}>
        <bdi>{s.projectName || '-'}</bdi>
      </span>
    ) : '-',
    title: (s) => s.projectName
  },
  {
    key: 'machine', label: 'Machine', className: 'col-machine', prio: 3, sortField: 'machine',
    render: (s) => s.machine || ''
  },
  {
    key: 'summary', label: 'Summary / Session Name', className: 'col-summary', prio: 1, sortField: 'summary',
    render: (s, ctx) => <EditableSummary sessionId={s.sessionId} sessionName={s.sessionName} summary={s.summary} source={s.source} onSave={ctx.onSummaryEdit} />
  },
  {
    key: 'model', label: 'Model', className: 'col-model', prio: 2, sortField: 'primaryModel',
    render: (s) => shortModel(s.primaryModel)
  },
  {
    key: 'subs', label: 'Subs', className: 'col-subs', prio: 3, sortField: 'subagentCount',
    render: (s) => s.subagentCount > 0 ? s.subagentCount : ''
  },
  {
    key: 'tokens', label: 'Tokens', className: 'col-tokens', prio: 2, sortField: 'totalTokens',
    render: (s) => measuredText(s.totalTokens, formatTokens)
  },
  {
    key: 'cost', label: 'Cost', className: 'col-cost', prio: 1, sortField: 'totalCost',
    render: (s) => measuredText(s.totalCost, formatCost)
  },
  {
    key: 'duration', label: 'Duration', className: 'col-duration', prio: 3, sortField: 'durationMs',
    render: (s) => measuredText(s.durationMs, formatDuration)
  },
  {
    key: 'turns', label: 'Turns', className: 'col-turns', prio: 3, sortField: 'turnCount',
    render: (s) => measuredText(s.turnCount, String)
  }
];
