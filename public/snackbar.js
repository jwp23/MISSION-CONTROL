// What a .snackbar holds. The element around it says how urgently it is announced.
export function SnackbarContent({ tag, onDismiss, children }) {
  return (
    <>
      <span className="snackbar-tag">{tag}</span>
      <span className="snackbar-body">{children}</span>
      <button type="button" className="snackbar-dismiss" aria-label="Dismiss" onClick={onDismiss}>✕</button>
    </>
  );
}
