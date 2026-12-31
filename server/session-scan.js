/**
 * Share one run of an async job between everyone who asks while it is running.
 * Only one refresh of the session index may run at a time in a process.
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
      // start() has given the error to its callers
    }
  }

  return { start, settled };
}

module.exports = { shareRunning };
