// Saving the status or the summary of a session, and what is said of the saves
// that failed.
import { jsonBody } from "./json-body.mjs";

// Resolves once the server has saved `value`, and rejects unless it has. `field`
// is 'status' or 'summary'.
export async function saveSessionField(sessionId, field, value) {
  const response = await fetch(`/api/sessions/${sessionId}/${field}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ [field]: value })
  });
  await jsonBody(response);
}

// An unsaved summary is given in full, since the table is back to the saved one.
export function saveFailureText(session, field, value, error) {
  const what = field === 'summary'
    ? `Summary "${value}"`
    : `Status of "${session.sessionName || session.summary || session.sessionId}"`;
  return `${what} not saved: ${error.message}`;
}

// The failures to show after one more save. Its `text` says how it failed, and is
// null when it did not; either way it replaces the failure of an earlier try.
export function withSaveResult(failures, { sessionId, field, text }) {
  const others = failures.filter(f => f.sessionId !== sessionId || f.field !== field);
  return text === null ? others : [...others, { sessionId, field, text }];
}
