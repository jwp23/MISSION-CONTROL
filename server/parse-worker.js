const { parentPort } = require('node:worker_threads');
const { readResult } = require('./parse-pool');

// One path in, one result out; null means the job is over
parentPort.on('message', async filePath => {
  if (filePath === null) parentPort.close();
  else parentPort.postMessage(await readResult(filePath));
});
