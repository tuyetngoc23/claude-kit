// Run: node --test src/lib/session-queue-many.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-many-')));
const root = path.join(base, 'repo');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(root);
fs.mkdirSync(sessions, { recursive: true });
spawnSync('git', ['-C', root, 'init', '-q'], { encoding: 'utf8' });

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const queue = await import('./session-queue.mjs');
const lanes = await import('./session-queue-lanes.mjs');
const { startTicks } = await import('./scope.mjs');

const children = [];
// The stand-ins of one test end before the next one starts: a test run may have few processes.
const endChildren = () => children.splice(0).forEach((child) => child.kill());
after(() => {
  endChildren();
  fs.rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  endChildren();
  fs.rmSync(queue.TICKETS_DIR, { recursive: true, force: true });
  fs.rmSync(lanes.NOTES_DIR, { recursive: true, force: true });
});

// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
const ID = (letter) => `${letter.repeat(8)}-0000-0000-0000-000000000000`;
// A process that stands in for a Claude Code session, with the status file Claude Code keeps.
const session = async (letter) => {
  const child = spawn(process.execPath, ['-e', SLEEP], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  const statusFile = path.join(sessions, `${child.pid}.json`);
  const owner = { pid: child.pid, born: startTicks(child.pid), statusFile, sessionId: ID(letter) };
  setStatus(owner, 'busy', letter);
  return owner;
};
// The time lies a second ahead, so it is later than any ticket written before.
const setStatus = (owner, status, letter = owner.sessionId[0]) =>
  fs.writeFileSync(
    owner.statusFile,
    JSON.stringify({
      pid: owner.pid,
      name: `fix-${letter}`,
      status,
      statusUpdatedAt: Date.now() + 1000,
    }),
  );
const TURN = { id: 'p1', agent: false };
const want = (claims, wide = false) => ({ claims, wide, turn: TURN });
const enter = (owner, places = 4) =>
  queue.enter(owner, { mode: 'auto', lanes: places, turn: TURN });
const ticketOf = (owner) => queue.readQueue().find((ticket) => queue.isMine(ticket, owner));
const open = (...owners) =>
  owners.map((owner) => ({ ticket: ticketOf(owner), turn: { state: 'open' } }));
const settings = (wait = '150') =>
  queue.queueSettings(
    { sideBySide: 4 },
    { CLAUDE_KIT_QUEUE_POLL_MS: '10', CLAUDE_KIT_QUEUE_WAIT_MS: wait },
  );
const change = (owner, data) => {
  const mine = ticketOf(owner);
  queue.inGate(() => queue.rewrite(mine, { ...mine.data, ...data }));
};
// The wait a hook of `owner` would note; this process stands in for that hook.
const waitsFor = (owner, other, { wide = false, also = [] } = {}) => {
  const wait = { for: ticketOf(other).seq, files: [], wide, at: Date.now() };
  if (also.length) wait.also = also.map((one) => ticketOf(one).seq);
  change(owner, { waits: { [process.pid]: wait } });
};
const yields = (other, mine) => lanes.yields(ticketOf(other), ticketOf(mine), queue.readQueue());
const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
};
// Three sessions at work, each with one file of its own in its open turn.
const trio = async () => {
  const [a, b, c] = [await session('a'), await session('b'), await session('c')];
  for (const owner of [a, b, c]) enter(owner);
  assert.ok(lanes.tryPass(a, want(['src/a.ts']), open(b, c)).mine);
  assert.ok(lanes.tryPass(b, want(['src/b.ts']), open(a, c)).mine);
  assert.ok(lanes.tryPass(c, want(['src/c.ts']), open(a, b)).mine);
  return { a, b, c };
};

describe('places', () => {
  test('four sessions work at once, the fifth is behind them', async () => {
    const owners = [];
    for (const letter of 'abcde') owners.push(await session(letter));
    const states = owners.map((owner) => enter(owner));
    assert.deepEqual(
      states.map((state) => queue.holds(state)),
      [true, true, true, true, false],
    );
    assert.equal(
      lanes.tryPass(owners[4], want(['src/e.ts']), open(...owners.slice(0, 4))).lost,
      true,
    );
    const passed = lanes.tryPass(owners[3], want(['src/d.ts']), open(...owners.slice(0, 3)));
    assert.deepEqual(passed.mine.data.turn.files, ['src/d.ts']);
  });

  test('a place is not given while a session behind keeps the directory to itself', async () => {
    const [a, b, c] = [await session('a'), await session('b'), await session('c')];
    enter(a, 1);
    assert.equal(queue.holds(enter(b, 1)), false);
    assert.ok(queue.holds(enter(c)));
    change(c, { wide: { at: Date.now() } });
    assert.equal(queue.holds(enter(b)), false);
    const waited = await queue.waitForTurn(b, settings(), { mode: 'auto', turn: TURN });
    assert.deepEqual(
      [waited.outcome, waited.held.head.seq, waited.held.alone],
      ['slice', ticketOf(c).seq, true],
    );
    assert.equal(queue.whyHeld(waited.held), 'keeps the directory to itself for a command');
    // The turn of that command is over: the place is given.
    setStatus(c, 'idle');
    assert.ok(queue.holds(enter(b)));
  });
});

describe('waits in a ring', () => {
  test('three sessions that wait for a file of each other: only the oldest passes', async () => {
    const { a, b, c } = await trio();
    waitsFor(a, b);
    waitsFor(b, c);
    waitsFor(c, a);
    assert.deepEqual([yields(b, a), yields(c, b), yields(a, c)], [true, false, false]);
    assert.ok(lanes.tryPass(b, want(['src/c.ts']), open(a, c)).blocked);
    assert.ok(lanes.tryPass(c, want(['src/a.ts']), open(a, b)).blocked);
    const passed = lanes.tryPass(a, want(['src/b.ts']), open(b, c));
    assert.deepEqual(passed.mine.data.turn.files, ['src/a.ts', 'src/b.ts']);
    // The wait of the one that passed is over, so the ring is open: nobody else passes early.
    assert.deepEqual([yields(c, b), yields(a, c)], [false, false]);
  });

  test('a ring among later sessions lets no earlier one outside it pass', async () => {
    const { a, b, c } = await trio();
    waitsFor(a, b);
    waitsFor(b, c);
    waitsFor(c, b);
    assert.deepEqual([yields(b, a), yields(c, b), yields(b, c)], [false, true, false]);
  });

  test('a wait names every session in the way, and each of them counts', async () => {
    const { a, b, c } = await trio();
    waitsFor(c, a, { also: [b] });
    waitsFor(b, c);
    assert.equal(yields(c, b), true);
    assert.equal(lanes.waitsFor(ticketOf(c), ticketOf(b)), true);
    assert.equal(lanes.waitsFor(ticketOf(b), ticketOf(a)), false);
  });

  test('a wait of a session that left, or that waits for a place, closes no ring', async () => {
    const { a, b, c } = await trio();
    waitsFor(a, b);
    waitsFor(b, c);
    waitsFor(c, a);
    change(c, { granted: null });
    assert.equal(yields(b, a), false);
    queue.leave(c);
    assert.equal(yields(b, a), false);
  });
});

describe('one that waits to be alone', () => {
  test('gives way to every call on files, whoever its wait names', async () => {
    const { a, b, c } = await trio();
    waitsFor(a, b, { wide: true });
    assert.deepEqual([yields(a, c), yields(a, b)], [true, true]);
    assert.ok(lanes.tryPass(c, want(['src/a.ts']), open(a, b)).mine);
  });

  test('is no part of a ring: whoever waits for a file of it passes', async () => {
    const { a, b, c } = await trio();
    waitsFor(b, c);
    waitsFor(c, a, { wide: true });
    assert.equal(yields(b, a), false);
    assert.ok(lanes.tryPass(a, want(['src/b.ts']), open(b, c)).blocked);
  });

  test('of three that want it, every later one is told at once', async () => {
    const { a, b, c } = await trio();
    waitsFor(a, b, { wide: true });
    for (const later of [b, c]) {
      const stuck = await lanes.waitToPass(later, settings('5000'), want([], true));
      assert.deepEqual([stuck.outcome, stuck.held.ticket.seq], ['stuck', ticketOf(a).seq]);
      assert.equal(ticketOf(later).data.waits?.[process.pid], undefined);
    }
  });

  test('the oldest of them waits on, whatever the later ones noted', async () => {
    const { a, b } = await trio();
    waitsFor(b, a, { wide: true });
    const waited = await lanes.waitToPass(a, settings(), want([], true));
    assert.equal(waited.outcome, 'slice');
    assert.equal(waited.held.others.length, 1);
  });
});

describe('a call that several open turns hold up', () => {
  test('notes all of them, and says so when the slice is over', async () => {
    const { a, b, c } = await trio();
    // The first pause follows the note: the slice ends there, however long `ps` took until then.
    const slice = { ...settings('60000') };
    let wait = null;
    const sleep = async () => {
      wait ??= ticketOf(c).data.waits[process.pid];
      slice.sliceMs = 0;
    };
    const waited = await lanes.waitToPass(c, slice, want(['src/a.ts', 'src/b.ts']), { sleep });
    assert.deepEqual(
      [wait.for, wait.also, wait.files, wait.wide],
      [ticketOf(a).seq, [ticketOf(b).seq], ['src/a.ts', 'src/b.ts'], false],
    );
    assert.equal(waited.outcome, 'slice');
    assert.deepEqual(
      [waited.held.ticket.seq, waited.held.others.map((entry) => entry.ticket.seq)],
      [ticketOf(a).seq, [ticketOf(b).seq]],
    );
    const { blocked, waits } = ticketOf(c).data;
    assert.equal(blocked.label, 'fix-a (aaaaaaaa) and fix-b (bbbbbbbb)');
    assert.deepEqual(Object.keys(blocked.since).sort(), [ID('a'), ID('b')]);
    assert.equal(waits?.[process.pid], undefined);
  });

  test('passes when the last of those turns is over', async () => {
    const { a, b, c } = await trio();
    const waiting = lanes.waitToPass(c, settings('5000'), want(['src/a.ts', 'src/b.ts']));
    assert.ok(await until(() => ticketOf(c).data.waits?.[process.pid]?.also));
    setStatus(a, 'idle');
    assert.ok(await until(() => ticketOf(c).data.waits?.[process.pid]?.for === ticketOf(b).seq));
    setStatus(b, 'idle');
    const waited = await waiting;
    assert.equal(waited.outcome, 'pass');
    assert.equal(waited.blocked.label, 'fix-a (aaaaaaaa) and fix-b (bbbbbbbb)');
    assert.deepEqual(waited.mine.data.turn.files, ['src/c.ts', 'src/a.ts', 'src/b.ts']);
  });
});
