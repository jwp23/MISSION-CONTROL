const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');

let jsonBody, server, url;

before(async () => {
  ({ jsonBody } = await import('../public/json-body.mjs'));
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

const get = async path => jsonBody(await fetch(`${url}${path}`));

test('gives the body of an answer', async () => {
  assert.deepEqual(await get('/list'), [1, 2]);
});

test('rejects with the error of a failed request, which is not data', async () => {
  await assert.rejects(get('/failed'), { message: 'EIO: i/o error' });
});

test('rejects with the status when a failed request says no more', async () => {
  await assert.rejects(get('/broken'), { message: 'HTTP 502' });
});
