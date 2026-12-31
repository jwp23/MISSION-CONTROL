const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { readTranscript } = require('./parser');

// Starting threads costs more than reading this few files directly
const CALLING_THREAD_LIMIT = 20;
const MAX_WORKERS = 8;
const WORKER_SCRIPT = path.join(__dirname, 'parse-worker.js');

/** The outcome of reading one transcript: its facts, or why it could not be read */
async function readResult(filePath) {
  try {
    return { facts: await readTranscript(filePath) };
  } catch (err) {
    // Only errors of the file system name a system call
    return err.syscall ? { error: err.message, unread: true, code: err.code } : { error: err.message };
  }
}

/** Paths ordered smallest first. A file that cannot be examined counts as empty */
async function sortBySize(paths) {
  const sized = await Promise.all(paths.map(async filePath => ({
    filePath,
    size: await fs.stat(filePath).then(stats => stats.size, () => 0)
  })));
  return sized.toSorted((a, b) => a.size - b.size).map(({ filePath }) => filePath);
}

/**
 * Work through the queue from its end. Each worker holds one file at a time,
 * so results cannot pile up faster than they are consumed.
 */
function parseOnWorkers(queue, onResult, { workers, workerScript }) {
  return new Promise((resolve, reject) => {
    let running = 0;
    let failure = null;

    const deliver = (filePath, result) => {
      if (failure) return;
      try {
        onResult(filePath, result);
      } catch (err) {
        failure = err;
        queue.length = 0;
      }
    };

    const startWorker = () => {
      const worker = new Worker(workerScript);
      let current = null;
      let crash = null;
      // null tells the worker there is nothing left to do
      const handOut = () => {
        current = queue.pop() ?? null;
        worker.postMessage(current);
      };

      running++;
      worker.on('message', ({ filePath, result }) => {
        // Under node --watch, Node posts messages of its own from every worker
        if (!result) return;
        deliver(filePath, result);
        handOut();
      });
      worker.on('error', err => { crash = err; });
      worker.on('exit', code => {
        running--;
        // A worker that exits still holding a file has died on it
        if (current !== null) {
          deliver(current, { error: crash?.message ?? `parse worker exited with code ${code}`, crashed: true });
          if (queue.length > 0) startWorker();
        }
        if (running > 0) return;
        if (failure) reject(failure);
        else resolve();
      });
      handOut();
    };

    const count = Math.min(workers, queue.length);
    for (let i = 0; i < count; i++) startWorker();
  });
}

/**
 * Read transcripts, calling onResult(path, { facts } | { error }) once per path
 * as each finishes. An error has `unread: true` and a `code` when the file could
 * not be opened or read, and `crashed: true` when the worker died; neither need be the
 * fault of what the file holds. Resolves when all are reported and every worker
 * has exited; rejects if onResult throws. workerScript is replaceable so tests
 * can make a worker die.
 */
async function parseFiles(paths, onResult, {
  workers = Math.max(1, Math.min(MAX_WORKERS, os.availableParallelism() - 1)),
  workerScript = WORKER_SCRIPT
} = {}) {
  if (paths.length <= CALLING_THREAD_LIMIT) {
    for (const filePath of paths) onResult(filePath, await readResult(filePath));
    return;
  }
  await parseOnWorkers(await sortBySize(paths), onResult, { workers, workerScript });
}

module.exports = { parseFiles, readResult };
