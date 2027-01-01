import { useState } from "react";
import { saveFailureText, saveSessionField, withSaveResult } from "./session-saves.mjs";

// Saves what is changed of sessions, and holds the failures until they are dismissed or a
// later try works. `onSaved` runs only once the server has the value, so that what is on
// screen stays the saved one.
export function useSessionSaves() {
  const [failures, setFailures] = useState([]);
  const save = (session, field, value, onSaved) => {
    const { sessionId } = session;
    const settle = (text) => setFailures(prev => withSaveResult(prev, { sessionId, field, text }));
    saveSessionField(sessionId, field, value).then(
      () => {
        settle(null);
        onSaved();
      },
      (error) => {
        console.error(error);
        settle(saveFailureText(session, field, value, error));
      });
  };
  return { failures, save, dismiss: () => setFailures([]) };
}
