const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let beadView;
before(async () => { ({ beadView } = await import('../public/bead-view.mjs')); });

const counts = (over = {}) => ({ hasBeads: true, created: 9, closed: 4, machine: null, failed: [], ...over });
const view = (over = {}) => beadView({ expected: true, beads: counts(), spend: 8, localSpend: null, machines: [], ...over });
const numbers = ({ closed, created, cost }) => ({ closed, created, cost });
const NONE = { closed: null, created: null, cost: null };

test('there is no bead block where no beads are expected', () => {
  assert.equal(view({ expected: false, beads: null }), null);
  assert.equal(view({ expected: false }), null);
});

test('counts that have not arrived are loading, with no numbers', () => {
  const loading = view({ beads: null });
  assert.equal(loading.state, 'loading');
  assert.deepEqual(numbers(loading), NONE);
});

test('a failed request leaves the counts unknown', () => {
  const failed = view({ beads: { error: true } });
  assert.equal(failed.state, 'unknown');
  assert.deepEqual(numbers(failed), NONE);
});

test('a failed export leaves the counts unknown and names each project once', () => {
  const partial = view({ beads: counts({ failed: ['demo', 'demo', 'other'] }) });
  assert.equal(partial.state, 'unknown');
  assert.deepEqual(numbers(partial), NONE);
  assert.equal(partial.title, 'Bead counts failed for demo, other');
});

test('there is no bead block when the response has no beads', () => {
  assert.equal(view({ beads: counts({ hasBeads: false }) }), null);
});

test('$/Bead is spend over beads closed', () => {
  const ready = view();
  assert.equal(ready.state, 'ready');
  assert.deepEqual(numbers(ready), { closed: 4, created: 9, cost: 2 });
  assert.equal(ready.costLoading, false);
  assert.equal(ready.label, '$/Bead');
  assert.equal(ready.title, '$/Bead = spend ÷ beads closed for the current scope and window');
});

const machines = [{ machine: 'desk' }, { machine: 'laptop' }];
const onDesk = (over = {}) => view({ beads: counts({ machine: 'desk' }), spend: 80, localSpend: 12, machines, ...over });

test('with a machine, $/Bead uses only that machine\'s spend', () => {
  const ready = onDesk();
  assert.equal(ready.cost, 3);
  assert.equal(ready.label, '$/Bead (this machine)');
  assert.equal(ready.title, 'Spend on this machine ÷ beads closed in the local checkout');
});

test('counts show while the spend they are divided into is still on its way', () => {
  for (const pending of [onDesk({ localSpend: null }), onDesk({ localSpend: undefined }), view({ spend: null })]) {
    assert.deepEqual(numbers(pending), { closed: 4, created: 9, cost: null });
    assert.equal(pending.costLoading, true);
  }
});

test('spend that could not be loaded leaves the cost unknown', () => {
  for (const lost of [onDesk({ localSpend: NaN }), view({ spend: NaN })]) {
    assert.equal(lost.cost, null);
    assert.equal(lost.costLoading, false);
  }
});

test('there is no cost without a closed bead, a matching machine, or a way to tell machines apart', () => {
  const costless = [
    view({ beads: counts({ closed: 0 }), spend: null }),
    view({ machines }),
    onDesk({ machines: [{ machine: 'laptop' }] })
  ];
  for (const ready of costless) {
    assert.equal(ready.cost, null);
    assert.equal(ready.costLoading, false);
  }
});

test('the label already names this machine while loading, when there are machines', () => {
  assert.equal(view({ beads: null, machines }).label, '$/Bead (this machine)');
  assert.equal(view({ beads: null }).label, '$/Bead');
});
