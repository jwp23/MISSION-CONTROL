// Not remembered when dismissed, so it is back on the next page load while access is missing.
export function AccessSnackbar({ notice, onDismiss }) {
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
