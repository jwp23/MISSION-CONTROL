import { SnackbarContent } from "./snackbar.js";

// Not remembered when dismissed, so it is back on the next page load while access is missing.
export function AccessSnackbar({ notice, onDismiss }) {
  if (!notice) return null;
  return (
    <output className="snackbar">
      <SnackbarContent tag="NO ACCESS" onDismiss={onDismiss}>
        {notice.message}
        {notice.paths.map(path => <span className="snackbar-path" key={path}>{path}</span>)}
      </SnackbarContent>
    </output>
  );
}
