import { useState } from "react";

// Collapsed state of a panel, remembered across reloads under `key`.
// `defaultCollapsed` is called when nothing is stored yet.
export function useStoredCollapse(key, defaultCollapsed) {
  const [collapsed, setCollapsed] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? defaultCollapsed() : stored === 'true';
  });
  const store = (next) => {
    localStorage.setItem(key, String(next));
    setCollapsed(next);
  };
  return [collapsed, store];
}
