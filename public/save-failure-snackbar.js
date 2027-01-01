import { SnackbarContent } from "./snackbar.js";

export function SaveFailureSnackbar({ failures, onDismiss }) {
  if (failures.length === 0) return null;
  return (
    <div className="snackbar" role="alert">
      <SnackbarContent tag="NOT SAVED" onDismiss={onDismiss}>
        {failures.map(({ sessionId, field, text }) => (
          <span className="snackbar-failure" key={`${sessionId}/${field}`}>{text}</span>
        ))}
      </SnackbarContent>
    </div>
  );
}
