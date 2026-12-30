const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');

async function freePort() {
  const probe = net.createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

function accepts(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 });
    const settle = (result) => { socket.destroy(); resolve(result); };
    socket.on('connect', () => settle(true));
    socket.on('error', () => settle(false));
    socket.on('timeout', () => settle(false));
  });
}

async function statusFor(hostHeader, port, urlPath) {
  const request = http.get({ host: '127.0.0.1', port, path: urlPath, headers: { host: hostHeader } });
  const [response] = await once(request, 'response');
  response.resume();
  return response.statusCode;
}

describe('dashboard server', () => {
  let root, server, port;

  // Runs the real entry point from a scratch copy, so it reads a throwaway
  // config.json and writes nothing into the repo.
  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-server-'));
    fs.cpSync(path.join(REPO, 'server'), path.join(root, 'server'), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
    port = await freePort();
    fs.writeFileSync(path.join(root, 'config.json'),
      JSON.stringify({ port, claudeDir: path.join(root, '.claude') }));

    server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
      env: { ...process.env, HOME: root },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve, reject) => {
      server.stdout.on('data', (chunk) => { if (chunk.includes('running at')) resolve(); });
      server.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
    });
  });

  after(async () => {
    if (server?.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('accepts connections on 127.0.0.1', async () => {
    assert.equal(await accepts('127.0.0.1', port), true);
  });

  it('refuses connections on every other address', async () => {
    const external = Object.values(os.networkInterfaces()).flat()
      .filter((a) => !a.internal && a.family === 'IPv4')
      .map((a) => a.address);
    // ::1 answers only when the server is bound to the wildcard address
    for (const host of ['::1', ...external]) {
      assert.equal(await accepts(host, port), false, `accepted a connection on ${host}`);
    }
  });

  it('serves requests addressed to localhost or 127.0.0.1', async () => {
    for (const name of ['localhost', '127.0.0.1']) {
      assert.equal(await statusFor(`${name}:${port}`, port, '/api/config'), 200, name);
    }
  });

  // A rebound DNS name reaches loopback but still sends its own Host header
  it('rejects requests addressed to any other host name', async () => {
    for (const urlPath of ['/api/config', '/']) {
      assert.equal(await statusFor(`rebound.example:${port}`, port, urlPath), 403, urlPath);
    }
  });
});
