export function BottomBar({ activeSessions }) {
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
