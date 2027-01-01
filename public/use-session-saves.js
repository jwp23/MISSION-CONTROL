import { useState } from "react";
import { createSessionSaves, saveSessionField } from "./session-saves.mjs";

// Saves what is changed of sessions, and holds the failures until they are dismissed or a
// later try works.
export function useSessionSaves() {
  const [failures, setFailures] = useState([]);
  const [saves] = useState(() => createSessionSaves({ send: saveSessionField, onFailures: setFailures }));
  return { failures, save: saves.save, dismiss: saves.dismiss };
}
