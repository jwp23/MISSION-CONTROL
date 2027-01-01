import { clickableProps } from "./clickable-props.mjs";

// `failed` says that the projects could not be loaded for the selected machine, so
// `projects` are those of another selection, or none. `activeSessions` is null when they
// could not be loaded, and `wipFailed` says that of the WIP marks.
export function Sidebar({ projects, failed, selectedProject, onSelect, activeSessions, wipCounts, wipFailed }) {
  const activeProjects = new Set((activeSessions ?? []).map(s => s.cwd));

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
        <span className="project-count">{failed ? '—' : totalSessions}{wipFailed && <span className="wip-count"> (— WIP)</span>}</span>
      </div>
      <div className="sidebar-divider"></div>
      {failed && <div className="sidebar-load-error" role="alert">Projects could not be loaded</div>}
      {!failed && projects.map(p => {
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
              {p.sessionCount}{wip > 0 ? <span className="wip-count"> ({wip} WIP)</span> : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}
