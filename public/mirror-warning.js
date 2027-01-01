// Session ids are UUIDs, so one shared across machines is never coincidence: a
// transcript history was copied. The dashboard credits the copy's sessions to
// the machine that owns them; the copy itself has to be fixed in the mirror.
export function MirrorWarning({ duplicates }) {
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
