// Run: node --test src/lib/session-queue-call.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { QUEUE_CHANGE, queueCall, queueVerdict } from './session-queue-call.mjs';

const words = (...texts) => texts.map((text) => ({ text }));
const verdict = (...texts) => queueVerdict(queueCall(words(...texts)));

describe('queueCall', () => {
  test('no words mean status', () => {
    const call = queueCall([]);
    assert.equal(call.action, 'status');
    assert.equal(call.changes, false);
    assert.deepEqual(call.words, []);
  });

  test('reads the action, its words and the options', () => {
    const call = queueCall(words('release', 'ab12cd34', '--json'));
    assert.equal(call.action, 'release');
    assert.deepEqual(call.words, ['ab12cd34']);
    assert.equal(call.json, true);
    assert.equal(call.changes, true);
    assert.equal(queueCall(words('status', '--help')).help, true);
    assert.equal(queueCall(words('status', '--force')).unknown, '--force');
  });

  test('a word built from a variable is marked', () => {
    assert.equal(queueCall([{ text: '$what', dynamic: true }]).changes, true);
    assert.equal(queueCall([{ text: 'release' }, { text: '$who', dynamic: true }]).dynamic, true);
  });
});

describe('queueVerdict', () => {
  test('looking at the queue needs no consent', () => {
    assert.equal(verdict(), null);
    assert.equal(verdict('status'), null);
    assert.equal(verdict('status', '--json'), null);
    assert.equal(verdict('release', '--help'), null);
  });

  test('taking a session out of the queue asks the user', () => {
    assert.equal(verdict('release').decision, 'ask');
    assert.equal(verdict('release', 'ab12cd34').decision, 'ask');
    assert.match(verdict('release').reason, /takes a session out of the queue/);
  });

  test('a call that cannot be read literally is refused', () => {
    const call = queueCall([{ text: 'release' }, { text: '$who', dynamic: true }]);
    assert.equal(queueVerdict(call).decision, 'deny');
    assert.equal(queueVerdict(queueCall([{ text: '$what', dynamic: true }])).decision, 'deny');
  });
});

describe('QUEUE_CHANGE', () => {
  test('matches the release call and nothing that only looks', () => {
    assert.equal(QUEUE_CHANGE.test('ckit queue release'), true);
    assert.equal(QUEUE_CHANGE.test('node bin/ckit queue release ab12cd34'), true);
    assert.equal(QUEUE_CHANGE.test('ckit queue status'), false);
    assert.equal(QUEUE_CHANGE.test('ckit guard release'), false);
  });
});
