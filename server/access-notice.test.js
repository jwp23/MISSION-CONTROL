const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let accessNotice;
before(async () => { ({ accessNotice } = await import('../public/access-notice.mjs')); });

const HISTORY = '/home/joe/mirror/desk/claude-code/history.jsonl';
const FOLDER = '/home/joe/mirror/laptop';

test('there is no notice while everything can be read', () => {
  assert.equal(accessNotice([], []), null);
});

test('a notice says that access is missing and names the path', () => {
  assert.deepEqual(accessNotice([HISTORY], []), {
    message: 'Access is missing to this path, so sessions may be missing or out of date:', paths: [HISTORY]
  });
});

test('a notice names every path', () => {
  assert.deepEqual(accessNotice([HISTORY, FOLDER], []), {
    message: 'Access is missing to these paths, so sessions may be missing or out of date:', paths: [HISTORY, FOLDER]
  });
});

test('a dismissed path is not named again, and another one is', () => {
  assert.equal(accessNotice([HISTORY], [HISTORY]), null);
  assert.deepEqual(accessNotice([HISTORY, FOLDER], [HISTORY]).paths, [FOLDER]);
});
