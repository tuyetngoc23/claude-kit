// Run: node --test src/lib/session-queue-lanes.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-lanes-')));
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
  setStatus(owner, 'busy');
  return owner;
};
// The time lies a second ahead, so it is later than any ticket written before.
const setStatus = (owner, status) =>
  fs.writeFileSync(
    owner.statusFile,
    JSON.stringify({ pid: owner.pid, name: 'fix', status, statusUpdatedAt: Date.now() + 1000 }),
  );
const TURN = { id: 'p1', agent: false };
const want = (claims, wide = false) => ({ claims, wide, turn: TURN });
const enter = (owner) => queue.enter(owner, { mode: 'auto', lanes: 2, turn: TURN });
const ticketOf = (owner) => queue.readQueue().find((ticket) => queue.isMine(ticket, owner));
const judged = (owner, state) => ({ ticket: ticketOf(owner), turn: { state } });
const settings = (wait = '150') =>
  queue.queueSettings(
    { sideBySide: 2 },
    { CLAUDE_KIT_QUEUE_POLL_MS: '10', CLAUDE_KIT_QUEUE_WAIT_MS: wait },
  );
// Two sessions at work; the first has src/a.ts in its turn.
const pair = async () => {
  const [a, b] = [await session('a'), await session('b')];
  enter(a);
  enter(b);
  assert.ok(lanes.tryPass(a, want(['src/a.ts']), [judged(b, 'open')]).mine);
  return { a, b };
};

describe('files that overlap', () => {
  test('a directory stands for every file below it', () => {
    assert.ok(lanes.overlaps('src/a.ts', 'src/a.ts'));
    assert.ok(lanes.overlaps('src', 'src/a.ts'));
    assert.ok(lanes.overlaps('src/app/a.ts', 'src/app'));
    assert.equal(lanes.overlaps('src/a.ts', 'src/a.tsx'), false);
    assert.equal(lanes.overlaps('src/app', 'src/application/a.ts'), false);
  });

  test('blocks names the files of a turn that a call would change as well', () => {
    const ticket = { data: { turn: { files: ['src/a.ts', 'src/app/b.ts', 'README.md'] } } };
    assert.deepEqual(lanes.blocks(ticket, ['src/app', 'src/a.ts']), ['src/a.ts', 'src/app/b.ts']);
    assert.deepEqual(lanes.blocks(ticket, ['docs/x.md']), []);
    assert.deepEqual(lanes.blocks({ data: {} }, ['src/a.ts']), []);
  });

  test('a note of a wait is settled by the call it was made for', () => {
    assert.ok(lanes.settles({ at: 1, prompt: 'p' }, want(['x'])));
    assert.ok(lanes.settles({ wide: true }, want([], true)));
    assert.equal(lanes.settles({ wide: true }, want(['src/a.ts'])), false);
    assert.ok(lanes.settles({ wide: false, files: ['src/a.ts'] }, want(['src'])));
    assert.equal(lanes.settles({ wide: false, files: ['src/a.ts'] }, want(['src/b.ts'])), false);
    assert.equal(lanes.settles({ wide: false, files: ['src/a.ts'] }, want([], true)), false);
  });
});

describe('tryPass', () => {
  test('a call passes when the open turn beside it holds none of its files', async () => {
    const { a, b } = await pair();
    const passed = lanes.tryPass(b, want(['src/b.ts']), [judged(a, 'open')]);
    assert.deepEqual(passed.mine.data.turn.files, ['src/b.ts']);
    assert.equal(typeof passed.mine.data.turn.times['src/b.ts'], 'number');
    const held = lanes.tryPass(b, want(['src/a.ts', 'src/c.ts']), [judged(a, 'open')]);
    assert.equal(held.blocked.seq, ticketOf(a).seq);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts']);
  });

  test('a turn that is over holds nothing, as long as its ticket is what was judged', async () => {
    const { a, b } = await pair();
    const seen = [judged(a, 'over')];
    // The owner came back to work after it was judged.
    enter(a);
    assert.deepEqual(lanes.tryPass(b, want(['src/a.ts']), seen), { again: true });
    assert.ok(lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'over')]).mine);
  });

  test('nothing passes on what was not looked at, or for a ticket that works here no more', async () => {
    const { a, b } = await pair();
    assert.deepEqual(lanes.tryPass(b, want(['src/b.ts'])), { again: true });
    queue.leave(b);
    assert.deepEqual(lanes.tryPass(b, want(['src/b.ts']), [judged(a, 'open')]), { lost: true });
    const c = await session('c');
    queue.enter(c, { mode: 'auto', lanes: 1 });
    assert.deepEqual(lanes.tryPass(c, want(['src/c.ts']), [judged(a, 'open')]), { lost: true });
  });

  test('a command that needs the directory to itself passes only alone', async () => {
    const { a, b } = await pair();
    assert.equal(
      lanes.tryPass(b, want([], true), [judged(a, 'over')]).blocked.seq,
      ticketOf(a).seq,
    );
    queue.leave(a);
    const passed = lanes.tryPass(b, want([], true));
    assert.equal(typeof passed.mine.data.wide.at, 'number');
  });

  test('a pass ends the notes of the wait it settles, and no others', async () => {
    const { a, b } = await pair();
    const waits = { [process.pid]: { for: 1, files: ['src/a.ts'], wide: false, at: Date.now() } };
    const notes = {
      waits,
      blocked: { at: 1, files: ['src/a.ts'], wide: false },
      denied: { at: 1, prompt: 'p1', files: ['src/a.ts'], wide: false },
    };
    queue.inGate(() => queue.rewrite(ticketOf(b), { ...ticketOf(b).data, ...notes }));
    const other = lanes.tryPass(b, want(['src/b.ts']), [judged(a, 'open')]).mine.data;
    assert.deepEqual(
      [other.waits, Boolean(other.blocked), Boolean(other.denied)],
      [{}, true, true],
    );
    setStatus(a, 'idle');
    const same = lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'over')]).mine.data;
    assert.deepEqual([same.blocked, same.denied], [undefined, undefined]);
  });
});

describe('two sessions that wait for each other', () => {
  const waitsFor = (owner, other, wide = false) => {
    const wait = { for: ticketOf(other).seq, files: [], wide, at: Date.now() };
    const mine = ticketOf(owner);
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, waits: { [process.pid]: wait } }));
  };

  test('between two waits for files the older ticket goes first', async () => {
    const { a, b } = await pair();
    lanes.tryPass(b, want(['src/b.ts']), [judged(a, 'open')]);
    waitsFor(b, a);
    assert.ok(lanes.yields(ticketOf(b), ticketOf(a)));
    assert.ok(lanes.tryPass(a, want(['src/b.ts']), [judged(b, 'open')]).mine);
    waitsFor(a, b);
    assert.equal(lanes.yields(ticketOf(a), ticketOf(b)), false);
    assert.ok(lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'open')]).blocked);
  });

  test('the one that waits to be alone gives way to a call on files, whatever its number', async () => {
    const { a, b } = await pair();
    waitsFor(a, b, true);
    assert.ok(lanes.yields(ticketOf(a), ticketOf(b)));
    assert.ok(lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'open')]).mine);
  });

  test('a wait for a file of somebody else gives way to nobody', async () => {
    const { a, b } = await pair();
    const wait = { for: 99, files: [], wide: false, at: Date.now() };
    const mine = ticketOf(a);
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, waits: { [process.pid]: wait } }));
    assert.equal(lanes.yields(ticketOf(a), ticketOf(b)), false);
  });
});

describe('a ring of waits through the queue of another clone', () => {
  const waitsFor = (owner, other) => {
    const wait = { for: ticketOf(other).seq, files: [], wide: false, at: Date.now() };
    const mine = ticketOf(owner);
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, waits: { [process.pid]: wait } }));
  };
  // A ticket as another queue holds it: made at `at`, with a hook that waits for `ahead` there.
  const far = (owner, seq, at, ahead = null) => {
    const wait = { for: ahead, files: [], wide: false, at: Date.now() };
    const waits = ahead ? { [process.pid]: wait } : {};
    const data = { pid: owner.pid, born: owner.born, sessions: [], at, granted: { at }, waits };
    return { seq, data };
  };

  test('the session that came first goes first, seen from either clone', async () => {
    const { a, b } = await pair();
    // Here b waits for a file of a. In the other clone b came first, and a waits for b there.
    waitsFor(b, a);
    const there = [far(b, 1, 1000), far(a, 2, 2000, 1)];
    const here = queue.readQueue();
    assert.equal(lanes.yields(ticketOf(a), ticketOf(b), here), false, 'no ring in this queue');
    assert.ok(lanes.yields(ticketOf(a), ticketOf(b), here, () => [there]));
    assert.equal(
      lanes.yields(there[0], there[1], there, () => [here]),
      false,
    );
    assert.ok(lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'open')], () => [there]).mine);
  });

  test('without a wait in the other clone a ticket there changes nothing', async () => {
    const { a, b } = await pair();
    waitsFor(b, a);
    const there = [far(b, 1, 1000), far(a, 2, 2000)];
    const here = queue.readQueue();
    assert.equal(
      lanes.yields(ticketOf(a), ticketOf(b), here, () => [there]),
      false,
    );
    assert.ok(lanes.tryPass(b, want(['src/a.ts']), [judged(a, 'open')], () => [there]).blocked);
  });

  test('a ring inside one queue keeps its own rule, whatever tickets its sessions hold elsewhere', async () => {
    const { a, b } = await pair();
    lanes.tryPass(b, want(['src/b.ts']), [judged(a, 'open')]);
    waitsFor(b, a);
    waitsFor(a, b);
    // In the other clone b came long before a, and nobody waits there.
    const there = [far(b, 1, 1000), far(a, 2, 2000)];
    const here = queue.readQueue();
    assert.ok(lanes.yields(ticketOf(b), ticketOf(a), here, () => [there]));
    assert.equal(
      lanes.yields(ticketOf(a), ticketOf(b), here, () => [there]),
      false,
    );
  });

  test('three sessions and two queues: only the one that came first of all goes on', () => {
    const [p1, p2, p3] = [1, 2, 3].map((n) => ({ pid: 9_000_000 + n, born: String(n) }));
    // p1 waits for p2 and p2 for p3 in one queue, p3 for p1 in the other.
    const one = [far(p2, 1, 100, 3), far(p1, 2, 300, 1), far(p3, 3, 400)];
    const two = [far(p1, 1, 200), far(p3, 2, 500, 1)];
    assert.ok(
      lanes.yields(one[2], one[0], one, () => [two]),
      'p2 passes the file of p3',
    );
    assert.equal(
      lanes.yields(one[0], one[1], one, () => [two]),
      false,
      'p1 waits for p2',
    );
    assert.equal(
      lanes.yields(two[0], two[1], two, () => [one]),
      false,
      'p3 waits for p1',
    );
    assert.equal(lanes.yields(one[2], one[0], one), false, 'the ring leaves this queue');
  });
});

describe('waitToPass', () => {
  test('passes at once when nothing is in the way, and without a question to git', async () => {
    const { a, b } = await pair();
    const ask = () => assert.fail('git was asked');
    setStatus(a, 'idle');
    const { recordChanges } = await import('./manifest.mjs');
    recordChanges(a.sessionId, ['src/a.ts']);
    const passed = await lanes.waitToPass(b, settings(), want(['src/a.ts']), { ask });
    assert.deepEqual([passed.outcome, passed.rounds, passed.blocked], ['pass', 0, null]);
    assert.equal(queue.readQueue().length, 2);
  });

  test('waits for the end of the other turn, and says whom it waited for', async () => {
    const { a, b } = await pair();
    setTimeout(() => setStatus(a, 'idle'), 60);
    const passed = await lanes.waitToPass(b, settings('5000'), want(['src/a.ts']));
    assert.equal(passed.outcome, 'pass');
    assert.ok(passed.rounds > 0);
    assert.deepEqual(
      [passed.blocked.label, passed.blocked.files, passed.blocked.wide],
      ['fix (aaaaaaaa)', ['src/a.ts'], false],
    );
    assert.deepEqual(passed.mine.data.waits, {});
  });

  test('comes back when the slice is over, and its wait is taken off the ticket', async () => {
    const { a, b } = await pair();
    // The slice is over after one look at the other session, however long `ps` takes for it.
    const once = settings('60000');
    const sleep = async () => void (once.sliceMs = 0);
    const back = await lanes.waitToPass(b, once, want(['src/a.ts']), { sleep });
    assert.equal(back.outcome, 'slice');
    assert.deepEqual([back.held.ticket.seq, back.held.files], [ticketOf(a).seq, ['src/a.ts']]);
    assert.deepEqual(ticketOf(b).data.waits, {});
    assert.equal(typeof ticketOf(b).data.blocked.at, 'number');
    // The first wait for the file counts from call to call.
    const at = ticketOf(b).data.blocked.at;
    await lanes.waitToPass(b, settings(), want(['src/a.ts']));
    assert.equal(ticketOf(b).data.blocked.at, at);
  });

  test('to be alone it waits until the other session has left, and asks git for that', async () => {
    const { a, b } = await pair();
    setStatus(a, 'idle');
    const { recordChanges } = await import('./manifest.mjs');
    recordChanges(a.sessionId, ['src/a.ts']);
    let asked = 0;
    const ask = () => ({
      state: asked++ < 2 ? 'pending' : 'clear',
      kind: 'uncommitted',
      files: [],
    });
    const fast = { ...settings('5000'), gitEveryMs: 0 };
    const passed = await lanes.waitToPass(b, fast, want([], true), { ask });
    assert.equal(passed.outcome, 'pass');
    assert.equal(asked, 3);
    assert.deepEqual(
      queue.readQueue().map((ticket) => ticket.data.pid),
      [b.pid],
    );
  });

  test('two that wait to be alone: the later ticket is told at once', async () => {
    const { a, b } = await pair();
    const wait = { for: ticketOf(b).seq, files: [], wide: true, at: Date.now() };
    const mine = ticketOf(a);
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, waits: { [process.pid]: wait } }));
    const stuck = await lanes.waitToPass(b, settings('5000'), want([], true));
    assert.deepEqual([stuck.outcome, stuck.held.ticket.seq], ['stuck', mine.seq]);
    assert.equal(ticketOf(b).data.waits?.[process.pid], undefined);
  });

  test('a ticket that was taken out is lost, not waited for', async () => {
    const { b } = await pair();
    queue.leave(b);
    assert.equal((await lanes.waitToPass(b, settings(), want(['src/b.ts']))).outcome, 'lost');
  });
});

describe('claims and notes', () => {
  test('claim adds files to a turn without a look at the others', async () => {
    const { a, b } = await pair();
    const before = ticketOf(b);
    const after = lanes.claim({ seq: before.seq }, ['src/a.ts', 'src/n.ts']);
    assert.deepEqual(after.data.turn.files, ['src/a.ts', 'src/n.ts']);
    assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) < 1, `${after.mtimeMs}`);
    assert.deepEqual(lanes.claim({ owner: a }, ['src/a.ts']).data.turn.files, ['src/a.ts']);
    assert.equal(lanes.claim({ owner: a }, []), null);
    assert.equal(lanes.claim({ seq: 99 }, ['x']), null);
  });

  test('a note left for a session is handed out once, oldest first', async () => {
    lanes.leaveNote(4242, 'first');
    await new Promise((resolve) => setTimeout(resolve, 5));
    lanes.leaveNote(4242, 'second');
    assert.deepEqual(lanes.takeNotes(4243), []);
    assert.deepEqual(lanes.takeNotes(4242), ['first', 'second']);
    assert.deepEqual(lanes.takeNotes(4242), []);
  });

  test('a note nobody fetched for a day is dropped', () => {
    lanes.leaveNote(4242, 'old');
    const dir = path.join(lanes.NOTES_DIR, '4242');
    const then = new Date(Date.now() - 25 * 3_600_000);
    for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), then, then);
    assert.deepEqual(lanes.takeNotes(4242), []);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
