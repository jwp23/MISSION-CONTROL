const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const express = require('express');
const { serveJsx } = require('./jsx');
const { scratchServer, startServer, stopServer } = require('./test-server');

const PUBLIC = path.join(__dirname, '..', 'public');
const SCRIPTS = fs.readdirSync(PUBLIC).filter((file) => file.endsWith('.js'));

let root;
let dir;
const servers = [];

/** Serves `folder` as the dashboard serves public/; resolves with the address. */
async function serve(folder) {
  const app = express();
  app.use(serveJsx(folder));
  app.use(express.static(folder));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

let origin;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-jsx-'));
  dir = path.join(root, 'public');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'view.js'), 'export const view = <div>hello</div>;\n');
  fs.writeFileSync(path.join(dir, 'broken.js'), 'export const view = <div></dv>;\n');
  fs.writeFileSync(path.join(dir, 'pure.mjs'), 'export const one = 1;\n');
  fs.writeFileSync(path.join(root, 'outside.js'), 'export const secret = <p />;\n');
  origin = await serve(dir);
});

after(() => {
  for (const server of servers) server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// Rejects anything that still holds JSX
const parseAsPlainJs = (code) => esbuild.transform(code, { loader: 'js' });

test('a .js file is served as plain JavaScript', async () => {
  const response = await fetch(`${origin}/view.js`);
  const code = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/javascript/);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.match(code, /from "react\/jsx-runtime"/);
  await parseAsPlainJs(code);
});

test('an unchanged file is not sent again', async () => {
  const etag = (await fetch(`${origin}/view.js`)).headers.get('etag');
  // Without this header of our own, fetch adds `Cache-Control: no-cache`, which rules out a 304
  const response = await fetch(`${origin}/view.js`, { headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' } });

  assert.equal(response.status, 304);
});

test('a syntax error answers 500 and logs where it is', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const response = await fetch(`${origin}/broken.js`);

  assert.equal(response.status, 500);
  assert.match(await response.text(), /broken\.js:1:\d+: ERROR/);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(logged.mock.calls[0].arguments[0], /broken\.js:1:\d+: ERROR/);
});

test('a .mjs file is served as it is', async () => {
  const response = await fetch(`${origin}/pure.mjs`);

  assert.equal(await response.text(), 'export const one = 1;\n');
});

test('a missing file answers 404', async () => {
  assert.equal((await fetch(`${origin}/missing.js`)).status, 404);
});

test('a file outside the folder is not served', async () => {
  for (const url of ['/..%2Foutside.js', '/%2e%2e%2foutside.js']) {
    const response = await fetch(`${origin}${url}`);

    assert.equal(response.status, 404, url);
    assert.doesNotMatch(await response.text(), /secret/, url);
  }
});

test('a malformed address answers 404', async () => {
  assert.equal((await fetch(`${origin}/%E0%A4%A.js`)).status, 404);
});

test('only reads are answered', async () => {
  assert.equal((await fetch(`${origin}/view.js`, { method: 'POST' })).status, 404);
});

test('every script in public/ is served as plain JavaScript', async () => {
  const real = await serve(PUBLIC);
  assert.ok(SCRIPTS.includes('app.js'));

  for (const file of SCRIPTS) {
    const response = await fetch(`${real}/${file}`);

    assert.equal(response.status, 200, file);
    await parseAsPlainJs(await response.text());
  }
});

test('every import of the page resolves', async () => {
  // Bundled in memory only: this fails on a missing file or a misspelt name
  await esbuild.build({
    entryPoints: [path.join(PUBLIC, 'app.js')],
    bundle: true,
    write: false,
    format: 'esm',
    packages: 'external',
    loader: { '.js': 'jsx' },
    jsx: 'automatic',
    logLevel: 'silent'
  });
});

test('index.html loads app.js as a module, without Babel', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');

  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
  assert.doesNotMatch(html, /babel/i);
});

test('the dashboard server transpiles its scripts', async (t) => {
  const scratch = await scratchServer();
  fs.cpSync(PUBLIC, path.join(scratch.root, 'public'), { recursive: true });
  const server = await startServer(scratch.root);
  t.after(async () => {
    await stopServer(server);
    fs.rmSync(scratch.root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${scratch.port}/app.js`);

  assert.equal(response.status, 200);
  await parseAsPlainJs(await response.text());
});
