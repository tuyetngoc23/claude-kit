// Run: node --test src/lib/session-queue.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-session-queue-')));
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
const { recordChanges } = await import('./manifest.mjs');
const { startTicks } = await import('./scope.mjs');

const moduleUrl = new URL('./session-queue.mjs', import.meta.url).href;
const scopeUrl = new URL('./scope.mjs', import.meta.url).href;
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
});

// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
// A process that stands in for a Claude Code session, with the status file Claude Code keeps.
const session = async (id, { status = 'busy' } = {}) => {
  const child = spawn(process.execPath, ['-e', SLEEP], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  const statusFile = status ? path.join(sessions, `${child.pid}.json`) : null;
  const owner = { pid: child.pid, born: startTicks(child.pid), statusFile, sessionId: id, child };
  if (status) setStatus(owner, status);
  return owner;
};
// The time lies a second ahead by default, so it is later than any ticket written before.
const setStatus = (owner, status, at = Date.now() + 1000, extra = {}) =>
  fs.writeFileSync(
    owner.statusFile,
    JSON.stringify({ pid: owner.pid, name: 'fix', status, statusUpdatedAt: at, ...extra }),
  );
const ended = (owner) =>
  new Promise((resolve) => {
    owner.child.on('exit', resolve);
    owner.child.kill();
  });
const settings = (config = {}, env = {}) =>
  queue.queueSettings(config, {
    CLAUDE_KIT_QUEUE_POLL_MS: '10',
    CLAUDE_KIT_QUEUE_WAIT_MS: '150',
    ...env,
  });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = (letter) => `${letter.repeat(8)}-0000-0000-0000-000000000000`;
// Starts `count` processes that run `code` at the same instant and collects what each prints.
const together = async (code, count, ...args) => {
  const at = Date.now() + 700;
  const runs = Array.from({ length: count }, () => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', code, String(at), ...args],
      { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    return new Promise((resolve) => child.on('close', () => resolve(out.trim())));
  });
  return Promise.all(runs);
};

describe('queueSettings', () => {
  test('the defaults', () => {
    const value = queue.queueSettings({}, {});
    assert.equal(value.enabled, true);
    assert.equal(value.release, 'pushed');
    assert.deepEqual([...value.modes], queue.QUEUE_MODES);
    assert.equal(value.sliceMs, 45 * 60_000);
    assert.deepEqual(
      [value.pollMs, value.gitEveryMs, value.watchMs, value.stickyMs],
      [500, 10_000, 10_000, 2000],
    );
  });

  test('reads the config and keeps to what it knows', () => {
    const value = queue.queueSettings(
      { release: 'turn', modes: ['auto', 'default', 7], waitMinutes: 9000 },
      {},
    );
    assert.equal(value.release, 'turn');
    assert.deepEqual([...value.modes], ['auto']);
    assert.equal(value.sliceMs, 715 * 60_000);
    assert.equal(queue.queueSettings({ release: 'never' }, {}).release, 'pushed');
    assert.equal(queue.queueSettings({ waitMinutes: -3 }, {}).sliceMs, 45 * 60_000);
    assert.equal(queue.queueSettings(undefined, {}).enabled, true);
  });

  test('can be switched off and sped up from the environment', () => {
    assert.equal(queue.queueSettings({ enabled: false }, {}).enabled, false);
    assert.equal(queue.queueSettings({}, { CLAUDE_KIT_SESSION_QUEUE: 'off' }).enabled, false);
    const fast = settings();
    assert.deepEqual(
      [fast.pollMs, fast.sliceMs, fast.gitEveryMs, fast.stickyMs],
      [10, 150, 200, 40],
    );
  });
});

describe('takesPart', () => {
  const value = queue.queueSettings({}, {});

  test('the modes that run on their own queue, the others do not', () => {
    for (const mode of queue.QUEUE_MODES) assert.equal(queue.takesPart(mode, value, {}), true);
    assert.equal(queue.takesPart('default', value, {}), false);
    assert.equal(queue.takesPart('plan', value, {}), false);
    assert.equal(queue.takesPart(undefined, value, {}), false);
  });

  test('a headless run queues in every mode but plan', () => {
    const headless = { CLAUDE_CODE_SESSION_ATTENDED: '0' };
    assert.equal(queue.takesPart('default', value, headless), true);
    assert.equal(queue.takesPart('plan', value, headless), false);
    assert.equal(queue.takesPart('default', value, { CLAUDE_CODE_SESSION_ATTENDED: '1' }), false);
  });
});

describe('ownerOf', () => {
  const env = (extra) => ({ CLAUDE_CONFIG_DIR: path.join(base, 'claude'), ...extra });

  test('is the process that has a status file: the parent, else the exported pid', async () => {
    const claude = await session(ID('a'));
    const direct = queue.ownerOf(ID('a'), env({}), claude.pid);
    assert.equal(direct.pid, claude.pid);
    assert.equal(direct.statusFile, claude.statusFile);
    assert.equal(direct.born, claude.born);
    const behindShell = queue.ownerOf(
      ID('a'),
      env({ CLAUDE_PID: String(claude.pid) }),
      process.pid,
    );
    assert.equal(behindShell.pid, claude.pid);
    assert.equal(behindShell.statusFile, claude.statusFile);
  });

  test('without a status file it is the exported pid while that lives, else the parent', async () => {
    const claude = await session(ID('b'), { status: null });
    const known = queue.ownerOf(ID('b'), env({ CLAUDE_PID: String(claude.pid) }), process.pid);
    assert.deepEqual([known.pid, known.statusFile], [claude.pid, null]);
    const stale = queue.ownerOf(ID('b'), env({ CLAUDE_PID: '99999999' }), process.pid);
    assert.equal(stale.pid, process.pid);
    assert.equal(queue.ownerOf(ID('b'), env({}), process.pid).pid, process.pid);
  });

  test('a status file left by an earlier process with that pid does not count', async () => {
    const claude = await session(ID('c'));
    fs.writeFileSync(claude.statusFile, JSON.stringify({ pid: claude.pid + 1, status: 'idle' }));
    assert.equal(queue.ownerOf(ID('c'), env({}), claude.pid).statusFile, null);
  });
});

describe('enter', () => {
  test('the first session holds the directory, the next one is behind it', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    const first = queue.enter(a, { mode: 'auto' });
    assert.equal(queue.holds(first), true);
    assert.deepEqual(
      [first.mine.seq, first.created, first.grantedNow, first.count],
      [1, true, true, 1],
    );
    assert.deepEqual(first.mine.data.since, { [ID('a')]: 0 });
    const second = queue.enter(b, { mode: 'auto' });
    assert.equal(queue.holds(second), false);
    assert.deepEqual([second.mine.seq, second.head.seq, second.count], [2, 1, 2]);
    assert.equal(second.mine.data.granted, undefined);
  });

  test('a session keeps its ticket from call to call', async () => {
    const a = await session(ID('a'));
    const first = queue.enter(a, { mode: 'auto' });
    const again = queue.enter(a, { mode: 'auto' });
    assert.deepEqual(
      [again.mine.seq, again.created, again.grantedNow],
      [first.mine.seq, false, false],
    );
    assert.equal(queue.readQueue().length, 1);
  });

  test('only what a session changes after it took the directory counts', async () => {
    const a = await session(ID('a'));
    recordChanges(ID('a'), ['src/before.ts']);
    const state = queue.enter(a, { mode: 'auto' });
    assert.equal(state.mine.data.since[ID('a')] > 0, true);
    recordChanges(ID('a'), ['src/after.ts', 'src/after.ts']);
    assert.deepEqual(queue.pendingFiles(queue.readQueue()[0]), ['src/after.ts']);
  });

  test('a new session id of the same process joins the ticket', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    recordChanges(ID('e'), ['src/earlier.ts']);
    const cleared = queue.enter({ ...a, sessionId: ID('e') }, { mode: 'auto' });
    assert.deepEqual(cleared.mine.data.sessions, [ID('a'), ID('e')]);
    assert.equal(cleared.mine.data.since[ID('e')] > 0, true);
    assert.equal(queue.readQueue().length, 1);
  });

  test('without `create` a session that has no ticket gets none', async () => {
    const a = await session(ID('a'));
    const state = queue.enter(a, { create: false });
    assert.deepEqual([state.mine, state.head, state.count], [null, null, 0]);
    assert.equal(queue.holds(state), false);
  });

  test('sessions that arrive at the same instant get one number each, and one of them holds', async () => {
    const code = `
      const queue = await import(${JSON.stringify(moduleUrl)});
      const { startTicks } = await import(${JSON.stringify(scopeUrl)});
      const owner = { pid: process.pid, born: startTicks(process.pid), statusFile: null, sessionId: null };
      while (Date.now() < Number(process.argv[1])) await new Promise((resolve) => setTimeout(resolve, 2));
      const state = queue.enter(owner, { mode: 'auto' });
      console.log(state.mine.seq + ':' + queue.holds(state));`;
    const out = await together(code, 8);
    const numbers = out.map((line) => Number(line.split(':')[0])).sort((x, y) => x - y);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(out.filter((line) => line.endsWith(':true')).length, 1);
  });

  test('the hooks of one session share one ticket', async () => {
    const a = await session(ID('a'));
    const code = `
      const queue = await import(${JSON.stringify(moduleUrl)});
      const [at, pid, born] = process.argv.slice(1);
      const owner = { pid: Number(pid), born, statusFile: null, sessionId: null };
      while (Date.now() < Number(at)) await new Promise((resolve) => setTimeout(resolve, 2));
      console.log(queue.enter(owner, { mode: 'auto' }).mine.seq);`;
    const out = await together(code, 6, String(a.pid), String(a.born));
    assert.deepEqual(out, Array(6).fill('1'));
    assert.equal(queue.readQueue().length, 1);
  });
});

describe('changing tickets', () => {
  test('a ticket is removed only as it was seen', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    const seen = queue.readQueue()[0];
    await pause(20);
    queue.enter(a, { mode: 'auto' });
    assert.equal(queue.removeIfSame(seen), false);
    assert.equal(queue.readQueue().length, 1);
    assert.equal(queue.removeIfSame(queue.readQueue()[0]), true);
    assert.equal(queue.readQueue().length, 0);
    assert.equal(queue.removeIfSame(seen), false);
  });

  test('a mark for the end of a turn keeps the time of the last work, and goes with the next work', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    const before = queue.readQueue()[0];
    await pause(20);
    const marked = queue.mark(a, { closed: 123 }, { keepTime: true });
    assert.equal(marked.data.closed, 123);
    assert.equal(Math.abs(marked.mtimeMs - before.mtimeMs) < 2, true);
    await pause(20);
    const worked = queue.enter(a, { mode: 'auto' }).mine;
    assert.equal(worked.data.closed, undefined);
    assert.equal(worked.mtimeMs > before.mtimeMs + 10, true);
    assert.equal(queue.mark(await session(ID('z')), { told: 'x' }), null);
  });

  test('leaving and releasing take a ticket out, and the next number is never reused while one waits', async () => {
    const [a, b, c] = [await session(ID('a')), await session(ID('b')), await session(ID('c'))];
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    assert.equal(queue.release(1).data.pid, a.pid);
    assert.equal(queue.release(1), null);
    assert.equal(queue.enter(c, { mode: 'auto' }).mine.seq, 3);
    assert.equal(queue.leave(b), true);
    assert.equal(queue.leave(b), false);
    assert.equal(queue.holds(queue.enter(c, { mode: 'auto' })), true);
  });

  test('a waiting session notes whom it waited for and from where their changes count', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    recordChanges(ID('a'), ['src/before.ts']);
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    recordChanges(ID('a'), ['src/a.ts', 'vendor/x.ts']);
    const noted = queue.noteAhead(b, queue.readQueue()[0]);
    assert.deepEqual(noted.data.ahead, [`fix (${ID('a').slice(0, 8)})`]);
    assert.deepEqual(queue.changedSince(noted.data.seen), ['src/a.ts', 'vendor/x.ts']);
  });

  test('a file nobody can read as a ticket is cleared once it has aged', async () => {
    fs.mkdirSync(queue.TICKETS_DIR, { recursive: true });
    const junk = path.join(queue.TICKETS_DIR, '00000007.json');
    fs.writeFileSync(junk, '{');
    const a = await session(ID('a'));
    assert.equal(queue.enter(a, { mode: 'auto' }).mine.seq, 8);
    assert.equal(fs.existsSync(junk), true);
    const then = new Date(Date.now() - 5000);
    fs.utimesSync(junk, then, then);
    queue.leave(a);
    assert.equal(queue.holds(queue.enter(a, { mode: 'auto' })), true);
    assert.equal(fs.existsSync(junk), false);
  });
});

describe('turnOf', () => {
  const head = async (id, options) => {
    const owner = await session(id, options);
    queue.enter(owner, { mode: 'auto' });
    return owner;
  };
  const turn = (options) => queue.turnOf(queue.readQueue()[0], options).state;

  test('follows the status Claude Code keeps', async () => {
    const a = await head(ID('a'));
    assert.equal(turn(), 'open');
    setStatus(a, 'idle');
    assert.equal(turn(), 'over');
    setStatus(a, 'waiting', Date.now() + 1000, { waitingFor: 'permission prompt' });
    assert.equal(turn(), 'open');
    setStatus(a, 'something new');
    assert.equal(turn(), 'open');
  });

  test('an idle status from before the last work is not the end of this turn', async () => {
    const a = await head(ID('a'));
    setStatus(a, 'idle', Date.now() - 60_000);
    assert.equal(turn(), 'open');
  });

  test('a turn that left a command in the background is over as well', async () => {
    const a = await head(ID('a'));
    setStatus(a, 'shell');
    assert.equal(turn(), 'over');
    setStatus(a, 'shell', Date.now() - 60_000);
    assert.equal(turn(), 'open');
  });

  test('without a status file the mark of the Stop hook counts once the ticket has rested', async () => {
    const a = await head(ID('a'), { status: null });
    assert.equal(turn({ watchedMs: 60_000, watchMs: 100 }), 'open');
    queue.mark(a, { closed: Date.now() }, { keepTime: true });
    assert.equal(turn({ watchedMs: 50, watchMs: 100 }), 'open');
    assert.equal(turn({ watchedMs: 100, watchMs: 100 }), 'over');
    assert.equal(turn(), 'open');
  });

  test('a process that ended, or another one under its pid, is gone', async () => {
    const a = await head(ID('a'));
    const ticket = queue.readQueue()[0];
    // /proc gives the start of a process in ticks, `ps` gives a date.
    const ticks = /^\d+$/.test(String(ticket.data.born));
    const born = (value) => ({ ...ticket, data: { ...ticket.data, born: value } });
    assert.equal(queue.ownerAlive(ticket), true);
    assert.equal(queue.ownerAlive(born(ticks ? '1' : 'Thu Jan 1 00:00:00 1970')), false);
    // A start mark of another kind cannot be compared, so it proves nothing.
    assert.equal(queue.ownerAlive(born(ticks ? 'Thu Jan 1 00:00:00 1970' : '1')), true);
    await ended(a);
    assert.equal(turn(), 'gone');
  });

  test('a ticket from before the machine started is gone', async () => {
    await head(ID('a'));
    const ticket = queue.readQueue()[0];
    const old = Date.now() - os.uptime() * 1000 - 120_000;
    assert.equal(queue.ownerAlive({ ...ticket, mtimeMs: old }), false);
    assert.equal(queue.surelyGone({ ...ticket, mtimeMs: old }), true);
  });

  test('the ticket of a process that answers no more is cleared, the others stay', async () => {
    const a = await head(ID('a'));
    const b = await head(ID('b'));
    await ended(a);
    const tickets = queue.readQueue();
    assert.deepEqual(tickets.map(queue.surelyGone), [true, false]);
    assert.deepEqual(
      queue.clearGone(tickets).map((ticket) => ticket.data.pid),
      [b.pid],
    );
    assert.deepEqual(
      queue.readQueue().map((ticket) => ticket.data.pid),
      [b.pid],
    );
    const rest = queue.readQueue();
    assert.equal(queue.clearGone(rest), rest);
  });

  test('another process under the pid of a ticket is not gone for certain', async () => {
    await head(ID('a'));
    const [ticket] = queue.readQueue();
    const ticks = /^\d+$/.test(String(ticket.data.born));
    const born = ticks ? '1' : 'Thu Jan 1 00:00:00 1970';
    const reused = { ...ticket, data: { ...ticket.data, born } };
    assert.deepEqual([queue.surelyGone(reused), queue.ownerAlive(reused)], [false, false]);
    assert.deepEqual(queue.clearGone([reused]), [reused]);
    assert.equal(queue.readQueue().length, 1);
  });

  test('a ticket that changed since it was read stays in the queue', async () => {
    const a = await head(ID('a'));
    const [seen] = queue.readQueue();
    await ended(a);
    queue.inGate(() => queue.rewrite(seen, { ...seen.data, mode: 'acceptEdits' }));
    assert.deepEqual(queue.clearGone([seen]), []);
    assert.equal(queue.readQueue().length, 1);
  });
});

describe('judgeHead', () => {
  const pushed = settings();
  const asking = (answers) => {
    const calls = [];
    const ask = (dir, files, options) => {
      calls.push({ dir, files, options });
      return answers[Math.min(calls.length, answers.length) - 1];
    };
    return { ask, calls };
  };
  const done = async (files = []) => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    recordChanges(ID('a'), files);
    setStatus(a, 'idle');
    return queue.readQueue()[0];
  };

  test('a session at work stays, and git is not asked', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    recordChanges(ID('a'), ['src/a.ts']);
    const { ask, calls } = asking([{ state: 'clear' }]);
    const verdict = queue.judgeHead(queue.readQueue()[0], pushed, {}, ask);
    assert.deepEqual([verdict.go, verdict.turn.state, calls.length], [false, 'open', 0]);
  });

  test('a session whose process ended goes', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    await ended(a);
    assert.equal(queue.judgeHead(queue.readQueue()[0], pushed).go, true);
  });

  test('a session that changed nothing and left a command in the background goes', async () => {
    const a = await session(ID('a'));
    queue.enter(a, { mode: 'auto' });
    setStatus(a, 'shell');
    const verdict = queue.judgeHead(queue.readQueue()[0], pushed);
    assert.deepEqual([verdict.go, verdict.turn.state], [true, 'over']);
  });

  test('under "turn" the end of the turn is enough', async () => {
    const head = await done(['src/a.ts']);
    const { ask, calls } = asking([{ state: 'pending', kind: 'uncommitted', files: ['src/a.ts'] }]);
    assert.equal(queue.judgeHead(head, settings({ release: 'turn' }), {}, ask).go, true);
    assert.equal(calls.length, 0);
  });

  test('under "pushed" a session that changed nothing goes without a question to git', async () => {
    const { ask, calls } = asking([{ state: 'pending' }]);
    assert.equal(queue.judgeHead(await done(), pushed, {}, ask).go, true);
    assert.equal(calls.length, 0);
  });

  test('under "pushed" it stays while git holds its files back, and git is asked at intervals', async () => {
    const head = await done(['src/a.ts', 'src/b.ts']);
    const pending = { state: 'pending', kind: 'uncommitted', files: ['src/a.ts'] };
    const { ask, calls } = asking([pending, { state: 'clear' }]);
    const memo = {};
    const first = queue.judgeHead(head, pushed, memo, ask);
    assert.deepEqual([first.go, first.pending], [false, pending]);
    assert.deepEqual([calls[0].dir, calls[0].files], [root, ['src/a.ts', 'src/b.ts']]);
    assert.equal(queue.judgeHead(head, pushed, memo, ask).go, false);
    assert.equal(calls.length, 1);
    memo.gitAt -= pushed.gitEveryMs;
    assert.equal(queue.judgeHead(head, pushed, memo, ask).go, true);
    assert.equal(calls.length, 2);
  });

  test('git that fails holds nobody, git that is slow gets more time', async () => {
    const head = await done(['src/a.ts']);
    assert.equal(queue.judgeHead(head, pushed, {}, asking([{ state: 'error' }]).ask).go, true);
    const { ask, calls } = asking([{ state: 'unknown' }, { state: 'unknown' }, { state: 'clear' }]);
    const memo = {};
    for (let round = 0; round < 3; round++) {
      queue.judgeHead(head, pushed, memo, ask);
      memo.gitAt -= pushed.gitEveryMs;
    }
    assert.deepEqual(
      calls.map((call) => call.options.timeoutMs),
      [3000, 6000, 12_000],
    );
  });
});

describe('files of this checkout', () => {
  test('a worktree or clone below the root is not part of it', () => {
    fs.mkdirSync(path.join(root, 'vendor', 'lib', '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'trees', 'fix', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'trees', 'fix', '.git'), 'gitdir: elsewhere\n');
    assert.equal(queue.nestedCheckout('vendor/lib/src/x.ts'), true);
    assert.equal(queue.nestedCheckout('trees/fix/src/x.ts'), true);
    assert.equal(queue.nestedCheckout('vendor/x.ts'), false);
    assert.equal(queue.nestedCheckout('src/deep/x.ts'), false);
    assert.equal(queue.nestedCheckout('x.ts'), false);
  });

  test('ownPath names a file of this checkout and nothing else', () => {
    assert.equal(queue.ownPath(path.join(root, 'src', 'a.ts')), 'src/a.ts');
    assert.equal(queue.ownPath('src/a.ts', { cwd: root }), 'src/a.ts');
    assert.equal(queue.ownPath(path.join(base, 'elsewhere.ts')), null);
    assert.equal(queue.ownPath(path.join(root, 'vendor', 'lib', 'x.ts')), null);
    assert.equal(queue.ownPath(undefined), null);
  });

  test('changedSince skips other checkouts and ids it cannot trust', () => {
    recordChanges(ID('f'), ['src/a.ts', 'vendor/lib/x.ts', 'src/a.ts']);
    assert.deepEqual(queue.changedSince({ [ID('f')]: 0, '../../etc': 0 }), ['src/a.ts']);
    assert.deepEqual(queue.changedSince({ [ID('f')]: 10_000 }), ['src/a.ts']);
    assert.deepEqual(queue.changedSince(undefined), []);
  });
});

describe('waitForTurn', () => {
  const fast = settings();
  // A wait that is to end in a grant gets time for it; one that is to see a change, a little more.
  const patient = settings({}, { CLAUDE_KIT_QUEUE_WAIT_MS: '20000' });

  test('gets the directory when the turn of the session ahead ends', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    const wait = queue.waitForTurn(b, patient, { mode: 'auto' });
    await pause(40);
    setStatus(a, 'idle');
    const result = await wait;
    assert.equal(result.outcome, 'granted');
    assert.equal(result.rounds > 0, true);
    assert.equal(queue.holds(result.state), true);
    assert.equal(result.state.grantedNow, true);
    assert.deepEqual(result.state.mine.data.ahead, [`fix (${ID('a').slice(0, 8)})`]);
    assert.deepEqual(
      queue.readQueue().map((ticket) => ticket.data.pid),
      [b.pid],
    );
  });

  test('comes back when the slice is over, with what it waits for', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    queue.enter(a, { mode: 'auto' });
    const result = await queue.waitForTurn(b, fast, { mode: 'auto' });
    assert.equal(result.outcome, 'slice');
    assert.equal(result.waitedMs >= 150, true);
    assert.deepEqual([result.held.place, result.held.count, result.held.go], [2, 2, false]);
    assert.equal(result.held.head.data.pid, a.pid);
    assert.equal(queue.readQueue().length, 2);
  });

  test('a session that is gone is passed without a wait, one after the other', async () => {
    const [a, b, c] = [await session(ID('a')), await session(ID('b')), await session(ID('c'))];
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    queue.enter(c, { mode: 'auto' });
    await Promise.all([ended(a), ended(b)]);
    const result = await queue.waitForTurn(c, fast, { mode: 'auto' });
    assert.deepEqual([result.outcome, result.rounds], ['granted', 0]);
    assert.equal(result.state.mine.data.ahead, undefined);
  });

  test('waits while git holds the files of the session ahead back', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    queue.enter(a, { mode: 'auto' });
    recordChanges(ID('a'), ['src/a.ts']);
    setStatus(a, 'idle');
    let pending = { state: 'pending', kind: 'uncommitted', files: ['src/a.ts'] };
    const wait = queue.waitForTurn(b, { ...patient, gitEveryMs: 20 }, { ask: () => pending });
    await pause(60);
    assert.equal(queue.readQueue().length, 2);
    pending = { state: 'clear' };
    assert.equal((await wait).outcome, 'granted');
  });

  test('a session whose ticket was taken out queues again at the end', async () => {
    const [a, b, c] = [await session(ID('a')), await session(ID('b')), await session(ID('c'))];
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    // The ticket goes after the first look at the queue and the slice ends after the second,
    // however long `ps` takes for a look.
    const timed = { ...patient };
    let looks = 0;
    const sleep = async () => {
      if (++looks > 1) return void (timed.sliceMs = 0);
      queue.release(2);
      queue.enter(c, { mode: 'auto' });
    };
    const result = await queue.waitForTurn(b, timed, { mode: 'auto', sleep });
    assert.equal(result.outcome, 'slice');
    assert.deepEqual(
      queue.readQueue().map((ticket) => ticket.data.pid),
      [a.pid, c.pid, b.pid],
    );
  });

  test('a session that started work again in the meantime is not removed', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    queue.enter(a, { mode: 'auto' });
    // The status still says idle from the turn before, while the ticket shows newer work.
    setStatus(a, 'idle', Date.now() - 60_000);
    const result = await queue.waitForTurn(b, fast, { mode: 'auto' });
    assert.equal(result.outcome, 'slice');
    assert.equal(queue.readQueue()[0].data.pid, a.pid);
  });

  test('ends quietly when its own Claude process is gone', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    queue.enter(a, { mode: 'auto' });
    queue.enter(b, { mode: 'auto' });
    await ended(b);
    const result = await queue.waitForTurn(b, settings({}, { CLAUDE_KIT_QUEUE_WAIT_MS: '5000' }));
    assert.equal(result.outcome, 'orphan');
  });
});

describe('describing the queue', () => {
  test('runsUnder follows the parents of a process', () => {
    const rows = [
      { pid: 10, ppid: 1 },
      { pid: 20, ppid: 10 },
      { pid: 30, ppid: 20 },
      { pid: 40, ppid: 1 },
    ];
    assert.equal(queue.runsUnder(30, 10, rows), true);
    assert.equal(queue.runsUnder(30, 20, rows), true);
    assert.equal(queue.runsUnder(30, 40, rows), false);
    assert.equal(queue.runsUnder(10, 10, rows), false);
    assert.equal(queue.runsUnder(99, 10, rows), false);
  });

  test('whyHeld says in one clause why the first session still holds the directory', () => {
    const open = (status) => queue.whyHeld({ turn: { state: 'open', status } });
    assert.equal(open({ status: 'busy' }), 'is at work');
    assert.equal(open(null), 'is at work');
    assert.equal(
      open({ status: 'waiting', waitingFor: 'permission prompt' }),
      'waits for the user (permission prompt)',
    );
    const over = (pending) => queue.whyHeld({ turn: { state: 'over' }, pending });
    assert.equal(
      over({ state: 'pending', kind: 'uncommitted', files: ['a.ts', 'b.ts'] }),
      'is done, but 2 files it changed are not committed: a.ts, b.ts',
    );
    assert.equal(
      over({ state: 'pending', kind: 'unpushed', files: ['a.ts'] }),
      'is done, but 1 file it changed is in a commit that no remote has yet: a.ts',
    );
    assert.match(over({ state: 'unknown' }), /git has not said yet/);
    assert.match(over(undefined), /lets it go/);
    assert.match(queue.whyHeld({ turn: { state: 'gone' } }), /process is gone/);
  });

  test('whyHeld reads a resting status older than the last work as a turn that starts', () => {
    const open = (status) => queue.whyHeld({ turn: { state: 'open', status: { status } } });
    assert.equal(open('idle'), 'is starting a turn');
    assert.equal(open('shell'), 'is starting a turn');
    assert.equal(open('compacting'), 'is at work (compacting)');
  });

  test('listed cuts a long list and says how much is left', () => {
    assert.equal(queue.listed(['a', 'b']), 'a, b');
    assert.equal(queue.listed(['a', 'b', 'c'], 2), 'a, b and 1 more');
  });
});

describe('side by side', () => {
  const turn = (id, agent = false) => ({ id, agent });
  const enter = (owner, extra = {}) => queue.enter(owner, { mode: 'auto', lanes: 2, ...extra });
  const ticketOf = (owner) => queue.readQueue().find((ticket) => queue.isMine(ticket, owner));
  const note = (owner, data) =>
    queue.inGate(() => queue.rewrite(ticketOf(owner), { ...ticketOf(owner).data, ...data }));

  test('`sideBySide` gives one to four places, anything else one', () => {
    assert.equal(queue.queueSettings({}, {}).lanes, 1);
    for (const places of [1, 2, 3, 4])
      assert.equal(queue.queueSettings({ sideBySide: places }, {}).lanes, places);
    for (const other of [0, 5, 2.5, -1, null, 'many'])
      assert.equal(queue.queueSettings({ sideBySide: other }, {}).lanes, 1);
  });

  test('the first two sessions work at once, the third is behind them', async () => {
    const [a, b, c] = [await session(ID('a')), await session(ID('b')), await session(ID('c'))];
    const first = enter(a);
    const second = enter(b);
    const third = enter(c);
    assert.deepEqual([first, second, third].map(queue.holds), [true, true, false]);
    assert.deepEqual(third.lane, [first.mine.seq, second.mine.seq]);
    assert.equal(second.grantedNow, true);
    assert.equal(third.mine.data.granted, undefined);
    // With one place the same queue has one holder: the second ticket waits again.
    assert.equal(queue.holds(queue.enter(b, { mode: 'auto' })), false);
    queue.leave(a);
    assert.equal(queue.holds(enter(c)), true);
  });

  test('a new message starts a new list of files, a subagent adds to the one it finds', async () => {
    const a = await session(ID('a'));
    enter(a, { turn: turn('p1') });
    note(a, { turn: { id: 'p1', files: ['src/a.ts'] }, blocked: { at: 1 }, wide: { at: 1 } });
    assert.deepEqual(enter(a, { turn: turn('p0', true) }).mine.data.turn.files, ['src/a.ts']);
    assert.ok(ticketOf(a).data.wide);
    // The next call of the main thread ends the command that ran alone.
    const same = enter(a, { turn: turn('p1') }).mine.data;
    assert.deepEqual(
      [same.turn.files, same.wide, same.blocked],
      [['src/a.ts'], undefined, { at: 1 }],
    );
    const next = enter(a, { turn: turn('p2') }).mine.data;
    assert.deepEqual([next.turn, next.blocked], [{ id: 'p2', files: [] }, undefined]);
  });

  test("a note on a ticket can leave the time of its owner's last work alone", async () => {
    const a = await session(ID('a'));
    const before = enter(a).mine;
    await pause(20);
    // However many notes: a time set under Node 20 or 22 reads a microsecond early.
    let kept = before;
    for (let x = 1; x <= 8; x++)
      kept = queue.inGate(() => queue.rewrite(kept, { ...kept.data, x }, { keepTime: true }));
    assert.equal(kept.data.x, 8);
    assert.ok(Math.abs(kept.mtimeMs - before.mtimeMs) < 1, `${kept.mtimeMs}, ${before.mtimeMs}`);
    await pause(20);
    assert.ok(queue.inGate(() => queue.rewrite(kept, kept.data)).mtimeMs > before.mtimeMs);
  });

  test('the wait of a hook counts while its process lives', async () => {
    const a = await session(ID('a'));
    const helper = await session(ID('h'));
    enter(a);
    const waits = {
      [process.pid]: { for: 2, files: ['src/a.ts'], wide: false, at: Date.now() },
      [helper.pid]: { for: 2, files: [], wide: true, at: Date.now() },
      [a.pid]: { for: 2, files: [], wide: true, at: Date.now() - 13 * 3_600_000 },
    };
    note(a, { waits });
    assert.deepEqual(
      queue
        .liveWaits(ticketOf(a))
        .map((wait) => [Number(wait.pid), wait.wide])
        .sort(),
      [
        [process.pid, false],
        [helper.pid, true],
      ].sort(),
    );
    await ended(helper);
    assert.deepEqual(
      queue.liveWaits(ticketOf(a)).map((wait) => Number(wait.pid)),
      [process.pid],
    );
  });

  test('nobody starts beside a session that waits to be alone or runs alone', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    enter(a);
    const wait = { for: 9, files: [], wide: true, at: Date.now() };
    note(a, { waits: { [process.pid]: wait } });
    assert.equal(queue.holds(enter(b)), false);
    // A wait for a file keeps nobody out.
    note(a, { waits: { [process.pid]: { ...wait, wide: false } } });
    assert.equal(queue.holds(enter(b)), true);
    queue.leave(b);
    // Sent back while it waited: the place beside it stays empty until the call comes again.
    note(a, { waits: {}, denied: { at: Date.now(), prompt: 'p1', wide: true } });
    assert.equal(queue.holds(enter(b)), false);
    note(a, { denied: { at: Date.now() - 6 * 60_000, prompt: 'p1', wide: true } });
    assert.equal(queue.holds(enter(b)), true);
    queue.leave(b);
    note(a, { denied: undefined, wide: { at: Date.now() } });
    assert.equal(queue.holds(enter(b)), false);
    // Its turn is over: whatever ran alone has ended.
    setStatus(a, 'idle', Date.now() + 1000);
    assert.equal(queue.holds(enter(b)), true);
  });

  test('without a status file the mark of the Stop hook ends the command that ran alone', async () => {
    const [a, b] = [await session(ID('a'), { status: null }), await session(ID('b'))];
    enter(a);
    note(a, { wide: { at: Date.now() - 1000 } });
    assert.equal(queue.holds(enter(b)), false);
    queue.mark(a, { closed: Date.now() }, { keepTime: true });
    assert.equal(queue.holds(enter(b)), true);
  });

  test('a turn that ends with a command in the background ends the command that ran alone', async () => {
    const [a, b] = [await session(ID('a')), await session(ID('b'))];
    enter(a);
    note(a, { wide: { at: Date.now() } });
    assert.equal(queue.holds(enter(b)), false);
    setStatus(a, 'shell', Date.now() + 1000);
    assert.equal(queue.holds(enter(b)), true);
  });

  test('a third session starts when either of the two is done', async () => {
    const [a, b, c] = [await session(ID('a')), await session(ID('b')), await session(ID('c'))];
    enter(a);
    enter(b);
    enter(c);
    const two = settings({ sideBySide: 2, release: 'turn' });
    const held = await queue.waitForTurn(c, two, { mode: 'auto' });
    assert.equal(held.outcome, 'slice');
    assert.deepEqual(
      [held.held.head.data.pid, held.held.others.map((other) => other.head.data.pid)],
      [a.pid, [b.pid]],
    );
    assert.deepEqual([held.held.place, held.held.count], [3, 3]);
    setTimeout(() => setStatus(b, 'idle'), 40);
    // A wait long enough for the looks at the processes where `ps` answers late.
    const patient = settings(
      { sideBySide: 2, release: 'turn' },
      { CLAUDE_KIT_QUEUE_WAIT_MS: '10000' },
    );
    const granted = await queue.waitForTurn(c, patient, { mode: 'auto' });
    assert.equal(granted.outcome, 'granted');
    assert.deepEqual(
      queue.readQueue().map((ticket) => [ticket.data.pid, Boolean(ticket.data.granted)]),
      [
        [a.pid, true],
        [c.pid, true],
      ],
    );
    assert.deepEqual(ticketOf(c).data.ahead.length, 2);
  });
});
