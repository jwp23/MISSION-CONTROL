const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let clickableProps;
before(async () => { ({ clickableProps } = await import('../public/clickable-props.mjs')); });

// A keydown event that records whether its default action was prevented.
function keyDown(key) {
  return { key, prevented: false, preventDefault() { this.prevented = true; } };
}

function activations() {
  const events = [];
  return { events, props: clickableProps((e) => events.push(e)) };
}

test('the element is a focusable button that activates on click', () => {
  const { events, props } = activations();
  assert.equal(props.role, 'button');
  assert.equal(props.tabIndex, 0);
  const click = {};
  props.onClick(click);
  assert.deepEqual(events, [click]);
});

test('Enter and Space activate it without their default action', () => {
  for (const key of ['Enter', ' ']) {
    const { events, props } = activations();
    const event = keyDown(key);
    props.onKeyDown(event);
    assert.deepEqual(events, [event]);
    assert.equal(event.prevented, true);
  }
});

test('other keys are left alone', () => {
  const { events, props } = activations();
  const event = keyDown('Tab');
  props.onKeyDown(event);
  assert.deepEqual(events, []);
  assert.equal(event.prevented, false);
});
