// Saving the status or the summary of a session, and what is said of the saves
// that failed.
import { jsonBody } from "./json-body.mjs";

// Resolves once the server has saved `value`, and rejects unless it has. `field`
// is 'status' or 'summary'.
export async function saveSessionField(sessionId, field, value) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${field}`, {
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

// Saves of one field of one session run one at a time, in the order they were made. The
// server could otherwise apply them in another order than their answers arrive in, and
// what is shown would not be what it has.
// `send(sessionId, field, value)` is saveSessionField; `onFailures` gets the failures to
// show after every save.
export function createSessionSaves({ send, onFailures }) {
  const latest = new Map(); // the last save made of each field that has one unanswered
  let failures = [];

  function show(next) {
    failures = next;
    onFailures(next);
  }

  async function run(session, field, value, onSaved) {
    const { sessionId } = session;
    try {
      await send(sessionId, field, value);
    } catch (error) {
      console.error(error);
      show(withSaveResult(failures, { sessionId, field, text: saveFailureText(session, field, value, error) }));
      return;
    }
    show(withSaveResult(failures, { sessionId, field, text: null }));
    onSaved();
  }

  return {
    // `onSaved` runs once the server has the value, and not at all when the save fails
    save(session, field, value, onSaved) {
      const key = `${field}/${session.sessionId}`;
      const earlier = latest.get(key) ?? Promise.resolve();
      const current = earlier.then(() => run(session, field, value, onSaved)).catch(console.error)
        .then(() => { if (latest.get(key) === current) latest.delete(key); });
      latest.set(key, current);
    },

    dismiss() { show([]); },
  };
}
