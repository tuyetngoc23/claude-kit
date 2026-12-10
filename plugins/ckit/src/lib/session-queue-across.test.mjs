// Run: node --test src/lib/session-queue-across.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-across-')));
const root = path.join(base, 'repo');
const clone = path.join(base, 'clone');
const third = path.join(base, 'third');
for (const dir of [root, clone, third]) fs.mkdirSync(dir, { recursive: true });

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const { projectHash, STATE_DIR } = await import('./root.mjs');
const { heldElsewhere, otherQueues, watchedElsewhere } = await import('./session-queue-across.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(path.join(STATE_DIR, 'projects'), { recursive: true, force: true }));

const stateOf = (dir) => path.join(STATE_DIR, 'projects', projectHash(dir));
// The state of a directory as a hook leaves it: the marker of its root, and tickets by number.
const queueOf = (dir, pids, { marker = dir } = {}) => {
  const tickets = path.join(stateOf(dir), 'queue', 'tickets');
  fs.mkdirSync(tickets, { recursive: true });
  if (marker) fs.writeFileSync(path.join(stateOf(dir), 'root'), `${marker}\n`);
  pids.forEach((pid, at) => {
    const data = { v: 1, pid, born: '1', sessions: [`session-${pid}`], at: 1 };
    const name = `${String(at + 1).padStart(8, '0')}.json`;
    fs.writeFileSync(path.join(tickets, name), JSON.stringify({ ...data, seq: at + 1 }));
  });
  return tickets;
};
const watch = (dir, id) => {
  const folder = path.join(stateOf(dir), 'queue', 'watch');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${id}.json`), '{}');
};

describe('the queues of other directories', () => {
  test('every directory with a queue but this one, with the root its marker names', () => {
    assert.deepEqual(otherQueues(), []);
    queueOf(root, [11]);
    const tickets = queueOf(clone, [11, 12]);
    const unnamed = queueOf(third, [13], { marker: null });
    fs.mkdirSync(path.join(STATE_DIR, 'projects', 'no-queue-here', 'sessions'), {
      recursive: true,
    });
    const found = otherQueues().sort((a, b) => String(a.root).localeCompare(String(b.root)));
    assert.deepEqual(
      found.map((queue) => [queue.root, queue.tickets]),
      [
        [clone, tickets],
        [null, unnamed],
      ],
    );
  });

  test('the tickets of a process there, each with the queue it stands in', () => {
    queueOf(root, [11]);
    queueOf(clone, [12, 11]);
    queueOf(third, [12]);
    const held = heldElsewhere([11, NaN, 1]);
    assert.deepEqual(
      held.map(({ root: where, ticket, queue }) => [where, ticket.seq, queue.length]),
      [[clone, 2, 2]],
    );
    assert.deepEqual(held[0].queue[0].data.pid, 12);
    const both = heldElsewhere([12]).map((entry) => entry.root);
    assert.deepEqual(both.sort(), [clone, third].sort());
    assert.deepEqual(heldElsewhere([99]), []);
    assert.deepEqual(heldElsewhere([]), []);
  });

  test('a queue nobody can name, and one whose directory is gone, hold nothing to act on', () => {
    queueOf(third, [11], { marker: null });
    queueOf(clone, [11], { marker: path.join(base, 'removed') });
    assert.deepEqual(heldElsewhere([11]), []);
    watch(third, 'toolu_1');
    watch(clone, 'toolu_1');
    assert.deepEqual(watchedElsewhere('toolu_1'), []);
  });

  test('where the queue of another directory watches a shell call', () => {
    queueOf(root, [11]);
    queueOf(clone, [11]);
    queueOf(third, [11]);
    watch(root, 'toolu_1');
    watch(clone, 'toolu_1');
    watch(third, 'toolu_2');
    assert.deepEqual(watchedElsewhere('toolu_1'), [clone]);
    assert.deepEqual(watchedElsewhere('toolu_2'), [third]);
    assert.deepEqual(watchedElsewhere('toolu_3'), []);
    assert.deepEqual(watchedElsewhere('../toolu_1'), []);
    assert.deepEqual(watchedElsewhere(undefined), []);
  });
});
