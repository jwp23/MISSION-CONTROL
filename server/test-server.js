/** Test support: the real server, run from a scratch copy of server/ with no network. */

const { spawn } = require('node:child_process');
const { randomInt } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');

/** A listener on `port`, or null when the port is taken. */
async function listenOn(port) {
  const listener = net.createServer().listen(port);
  try {
    await once(listener, 'listening');
    return listener;
  } catch (err) {
    if (err.code === 'EADDRINUSE') return null;
    throw err;
  }
}

/**
 * A port for a server to take later. A port the system picks can be given out again before then,
 * so this one comes from below that range, and no other test process gets it: each holds the
 * listener 10000 below every port it was given until it exits.
 */
async function freePort() {
  for (;;) {
    const port = randomInt(20_000, 30_000);
    const claim = await listenOn(port - 10_000);
    if (!claim) continue;
    claim.unref();
    const probe = await listenOn(port);
    if (probe) {
      probe.close();
      await once(probe, 'close');
      return port;
    }
    claim.close();
  }
}

async function getJson(port, urlPath) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return response.json();
}

/** A scratch copy of the server, so it reads a throwaway config.json and writes nothing into the repo. */
async function scratchServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-server-'));
  fs.cpSync(path.join(REPO, 'server'), path.join(root, 'server'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
  const port = await freePort();
  fs.writeFileSync(path.join(root, 'config.json'),
    JSON.stringify({ port, claudeDir: path.join(root, '.claude'), timeSaved: { multiplier: 8 } }));
  // Preloaded into the server, so its price refresh stays off the network
  fs.writeFileSync(path.join(root, 'no-network.js'),
    "global.fetch = async () => { throw new Error('no network in tests'); };\n");
  return { root, port };
}

// What the server logs once its price refresh has found that there is no network
const NO_PRICES = /^pricing: using last known prices \(no network in tests\)$/m;

/**
 * Runs the real entry point of a scratch copy, with `nodeArgs` added to Node's own; resolves once
 * it is listening and has logged `expected`.
 */
async function startServer(root, { env = {}, stderr = 'inherit', expected = [NO_PRICES], nodeArgs = [] } = {}) {
  const args = [...nodeArgs, '--require', path.join(root, 'no-network.js'), path.join(root, 'server', 'index.js')];
  const server = spawn(process.execPath, args, {
    env: { ...process.env, HOME: root, ...env },
    stdio: ['ignore', 'pipe', stderr]
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      server.kill();
      reject(new Error(`server did not start as expected: ${output}`));
    }, 5000);
    server.stdout.on('data', (chunk) => {
      output += chunk;
      if (![/running at/, ...expected].every((line) => line.test(output))) return;
      clearTimeout(deadline);
      resolve();
    });
    server.on('exit', (code) => {
      clearTimeout(deadline);
      reject(new Error(`server exited with ${code}`));
    });
  });
  return server;
}

async function stopServer(server) {
  // exitCode stays null for a server ended by a signal
  if (server?.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, 'close');
  }
}

module.exports = { NO_PRICES, getJson, scratchServer, startServer, stopServer };
