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
  app.use(express.static(folder, { dotfiles: 'ignore' }));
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
  fs.mkdirSync(path.join(root, 'public-evil'));
  fs.writeFileSync(path.join(root, 'public-evil', 'x.js'), 'export const secret = <p />;\n');
  fs.mkdirSync(path.join(dir, 'folder.js'));
  fs.writeFileSync(path.join(dir, '.hidden.js'), 'export const secret = <p />;\n');
  fs.mkdirSync(path.join(dir, '.private'));
  fs.writeFileSync(path.join(dir, '.private', 'x.js'), 'export const secret = <p />;\n');
  fs.writeFileSync(path.join(dir, 'locked.js'), 'export const locked = 1;\n', { mode: 0o000 });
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
  for (const url of ['/..%2Foutside.js', '/%2e%2e%2foutside.js', '/..%2fpublic-evil/x.js']) {
    const response = await fetch(`${origin}${url}`);

    assert.equal(response.status, 404, url);
    assert.doesNotMatch(await response.text(), /secret/, url);
  }
});

test('an address that can lead to no file answers 404 and logs nothing', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});

  for (const url of ['/view.js/x.js', '/a%00.js', `/${'a'.repeat(300)}.js`, '/folder.js']) {
    const response = await fetch(`${origin}${url}`);

    assert.equal(response.status, 404, url);
    assert.ok(!(await response.text()).includes(root), url);
  }
  assert.equal(logged.mock.callCount(), 0);
});

test('a file that cannot be read answers 500 without saying where it is', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const response = await fetch(`${origin}/locked.js`);

  assert.equal(response.status, 500);
  assert.equal(await response.text(), 'The script could not be served. The server log says why.');
  assert.equal(logged.mock.callCount(), 1);
  assert.match(logged.mock.calls[0].arguments[0], /EACCES.*locked\.js/);
});

test('a file or folder whose name starts with a dot is not served', async () => {
  for (const url of ['/.hidden.js', '/.private/x.js', '/%2ehidden.js']) {
    const response = await fetch(`${origin}${url}`);

    assert.equal(response.status, 404, url);
    assert.doesNotMatch(await response.text(), /secret/, url);
  }
});

test('HEAD answers with the headers of the transpiled script and no body', async () => {
  const get = await fetch(`${origin}/view.js`);
  const head = await fetch(`${origin}/view.js`, { method: 'HEAD' });

  assert.equal(head.status, 200);
  for (const header of ['content-type', 'content-length', 'etag', 'cache-control']) {
    assert.equal(head.headers.get(header), get.headers.get(header), header);
  }
  assert.equal(await head.text(), '');
});

test('the source map leads back to the JSX', async () => {
  const code = await (await fetch(`${origin}/view.js`)).text();
  const [, base64] = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)/.exec(code);
  const map = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));

  assert.deepEqual(map.sources, ['view.js']);
  assert.deepEqual(map.sourcesContent, ['export const view = <div>hello</div>;\n']);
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
  await assert.doesNotReject(esbuild.build({
    entryPoints: [path.join(PUBLIC, 'app.js')],
    bundle: true,
    write: false,
    format: 'esm',
    packages: 'external',
    loader: { '.js': 'jsx' },
    jsx: 'automatic',
    logLevel: 'silent'
  }));
});

test('index.html loads app.js as a module, without Babel', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');

  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
  assert.doesNotMatch(html, /babel/i);
});

test('the dashboard server transpiles its scripts and serves nothing from a dot folder', async (t) => {
  const scratch = await scratchServer();
  fs.cpSync(PUBLIC, path.join(scratch.root, 'public'), { recursive: true });
  fs.mkdirSync(path.join(scratch.root, 'public', '.private'));
  fs.writeFileSync(path.join(scratch.root, 'public', '.private', 'x.js'), 'export const secret = 1;\n');
  const server = await startServer(scratch.root);
  t.after(async () => {
    await stopServer(server);
    fs.rmSync(scratch.root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${scratch.port}/app.js`);

  assert.equal(response.status, 200);
  await parseAsPlainJs(await response.text());
  assert.equal((await fetch(`http://127.0.0.1:${scratch.port}/.private/x.js`)).status, 404);
});
