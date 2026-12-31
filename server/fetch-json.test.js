const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');

let fetchJson, server, url;

before(async () => {
  ({ fetchJson } = await import('../public/fetch-json.mjs'));
  const answers = {
    '/list': [200, '[1,2]'], '/failed': [500, '{"error":"EIO: i/o error"}'], '/broken': [502, '<html>Bad gateway</html>']
  };
  server = http.createServer((req, res) => {
    const [status, body] = answers[req.url];
    res.writeHead(status).end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('gives the body of an answer', async () => {
  assert.deepEqual(await fetchJson(`${url}/list`), [1, 2]);
});

test('rejects with the error of a failed request, which is not data', async () => {
  await assert.rejects(fetchJson(`${url}/failed`), { message: 'EIO: i/o error' });
});

test('rejects with the status when a failed request says no more', async () => {
  await assert.rejects(fetchJson(`${url}/broken`), { message: 'HTTP 502' });
});
