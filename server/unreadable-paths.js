const fs = require('node:fs');
const path = require('node:path');

const DENIED_CODES = new Set(['EACCES', 'EPERM']);

/** The outermost folder on the way to a path that may not be entered, or the path itself when all of them may. */
function whereDenied(filePath) {
  const folder = path.dirname(filePath);
  if (folder === filePath) return filePath;
  try {
    fs.accessSync(folder, fs.constants.X_OK);
  } catch (err) {
    if (DENIED_CODES.has(err.code)) return whereDenied(folder);
  }
  return filePath;
}

/**
 * Keeps the paths that a refresh lacks the permission to read. What is there
 * may be as it was, so the index must not forget it, and the user is told.
 * `log` takes the line about each path.
 */
function trackUnreadable(log = (line) => console.error(line)) {
  const denied = new Set();
  const hidden = new Set();

  /**
   * Note a failed read, logging each path once. Returns false, and does nothing,
   * when it failed for another reason than permission. `hides` is the folder
   * whose transcripts cannot be known without the path, if not the path itself.
   */
  function note(filePath, err, hides = filePath) {
    if (!DENIED_CODES.has(err.code)) return false;
    const where = whereDenied(path.resolve(filePath));
    if (!denied.has(where)) log(`Error reading ${where}: ${err.message}`);
    denied.add(where);
    hidden.add(where).add(path.resolve(hides));
    return true;
  }

  /** Whether a path that was not found may be there all the same. */
  function hides(filePath) {
    for (let at = path.resolve(filePath); ; at = path.dirname(at)) {
      if (hidden.has(at)) return true;
      if (at === path.dirname(at)) return false;
    }
  }

  return { note, hides, paths: () => Array.from(denied) };
}

module.exports = { trackUnreadable };
