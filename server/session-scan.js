/**
 * Share one run of an async job between everyone who asks while it is running.
 * Overlapping transcript scans can drop each other's cache entries.
 */
function shareRunning(run) {
  let running = null;

  function start() {
    running ??= Promise.resolve().then(run).finally(() => { running = null; });
    return running;
  }

  /** Resolves when the active run, if any, ends; a failed run is for start()'s callers. */
  async function settled() {
    try {
      await running;
    } catch {
      // Reported by whoever called start()
    }
  }

  return { start, settled };
}

module.exports = { shareRunning };
