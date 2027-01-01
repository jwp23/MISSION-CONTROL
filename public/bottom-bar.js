// `activeSessions` is null when they could not be loaded.
export function BottomBar({ activeSessions }) {
  let active = <span>No active sessions</span>;
  if (activeSessions === null) {
    active = <span className="active-load-error" role="alert">Active sessions could not be loaded</span>;
  } else if (activeSessions.length > 0) {
    active = (
      <span className="active-indicator">
        ● ACTIVE: {activeSessions.map(s =>
          `${s.cwd.split('/').pop()} (pid:${s.pid})`
        ).join(' | ')}
      </span>
    );
  }

  return (
    <div className="bottom-bar">
      <span>{active}</span>
      <span>CC-MISSION-CONTROL v0.1.0</span>
    </div>
  );
}
