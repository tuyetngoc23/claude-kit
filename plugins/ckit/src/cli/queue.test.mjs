// Run: node --test src/cli/queue.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-cli-')));
const root = path.join(base, 'repo');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(sessions, { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
spawnSync('git', ['-C', root, 'init', '-q'], { encoding: 'utf8' });

// ckit reads its root and its state directory once, when its modules load.
const vars = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_KIT_SESSION_QUEUE: '',
  CLAUDE_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '',
};
Object.assign(process.env, vars);
// These tests are about sessions that take turns; the ones side by side have a file of their own.
fs.mkdirSync(vars.CLAUDE_KIT_CONFIG_DIR, { recursive: true });
const pinned = JSON.stringify({ sessionQueue: { sideBySide: 1 } });
fs.writeFileSync(path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'), pinned);
const queue = await import('../lib/session-queue.mjs');
const { recordChanges } = await import('../lib/manifest.mjs');
const { startTicks } = await import('../lib/scope.mjs');

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const ckit = (args, extra = {}) => {
  const options = { cwd: root, env: { ...process.env, ...extra }, encoding: 'utf8' };
  const run = spawnSync(process.execPath, [bin, 'queue', ...args], options);
  return { code: run.status, out: run.stdout, err: run.stderr };
};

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
const session = async (id, mode, status = 'busy') => {
  const child = spawn(process.execPath, ['-e', SLEEP], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  const statusFile = path.join(sessions, `${child.pid}.json`);
  const owner = { pid: child.pid, born: startTicks(child.pid), statusFile, sessionId: id };
  queue.enter(owner, { mode });
  setStatus(owner, status);
  return owner;
};
const setStatus = (owner, status) =>
  fs.writeFileSync(
    owner.statusFile,
    JSON.stringify({ pid: owner.pid, name: 'fix', status, statusUpdatedAt: Date.now() + 1000 }),
  );
const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const pids = () => queue.readQueue().map((ticket) => ticket.data.pid);

describe('ckit queue status', () => {
  test('an empty queue', () => {
    const shown = ckit([]);
    assert.equal(shown.code, 0, shown.err);
    assert.match(
      shown.out,
      /^session queue of .*repo: the next session starts when a turn is over and its files are committed and pushed\n {2}nobody is in the queue\n$/,
    );
    const json = JSON.parse(ckit(['status', '--json']).out);
    const head = { root, enabled: true, release: 'pushed', sideBySide: 1 };
    assert.deepEqual(json, { ...head, tickets: [] });
    assert.equal(fs.existsSync(queue.TICKETS_DIR), false);
  });

  test('says who holds the directory and who waits', async () => {
    const a = await session(A, 'auto');
    const b = await session(B, 'acceptEdits');
    const shown = ckit(['status'], { CLAUDE_SESSION_ID: B });
    assert.equal(shown.code, 0, shown.err);
    const [, first, second] = shown.out.split('\n');
    assert.match(
      first,
      /^ {2}1 {2}fix \(aaaaaaaa\) · auto · is at work · holds the directory for \d+ s$/,
    );
    assert.match(
      second,
      /^ {2}2 {2}fix \(bbbbbbbb\), this session · acceptEdits · waits · in the queue for \d+ s$/,
    );
    const { tickets } = JSON.parse(ckit(['--json']).out);
    assert.deepEqual(
      tickets.map((row) => [row.place, row.holds, row.pid, row.state, row.thisSession]),
      [
        [1, true, a.pid, 'open', false],
        [2, false, b.pid, 'open', false],
      ],
    );
  });

  test('names the files that keep a finished session at the head, and changes nothing', async () => {
    const a = await session(A, 'auto');
    await session(B, 'auto');
    recordChanges(A, ['src/a.ts']);
    setStatus(a, 'idle');
    const before = queue.readQueue().map((ticket) => [ticket.raw, ticket.mtimeMs]);
    const shown = ckit([]);
    assert.match(
      shown.out,
      /1 {2}fix \(aaaaaaaa\) · auto · is done, but 1 file it changed is not committed: src\/a\.ts · holds/,
    );
    const { tickets } = JSON.parse(ckit(['--json']).out);
    assert.deepEqual(
      [tickets[0].state, tickets[0].pending.kind, tickets[0].pending.files],
      ['over', 'uncommitted', ['src/a.ts']],
    );
    assert.deepEqual(
      queue.readQueue().map((ticket) => [ticket.raw, ticket.mtimeMs]),
      before,
    );
  });

  test('says so when the queue is off or follows another rule', async () => {
    assert.match(ckit([], { CLAUDE_KIT_SESSION_QUEUE: 'off' }).out, /repo: off \(sessionQueue/);
    const config = path.join(base, 'turn.json');
    fs.writeFileSync(config, JSON.stringify({ sessionQueue: { release: 'turn' } }));
    assert.match(
      ckit([], { CLAUDE_KIT_CONFIG: config }).out,
      /repo: the next session starts when a turn is over\n/,
    );
  });
});

describe('ckit queue release', () => {
  test('takes the first session out and names the next one', async () => {
    const a = await session(A, 'auto');
    const b = await session(B, 'auto');
    recordChanges(A, ['src/a.ts']);
    const done = ckit(['release']);
    assert.equal(done.code, 0, done.err);
    assert.match(done.out, /^fix \(aaaaaaaa\) is out of the queue of .*repo\.$/m);
    assert.match(done.out, /^It changed 1 file while it held the directory: src\/a\.ts\. Check/m);
    assert.match(done.out, /^It is still at work: its next call joins the queue again/m);
    assert.match(done.out, /^Next: fix \(bbbbbbbb\)\.$/m);
    assert.deepEqual(pids(), [b.pid]);
    setStatus(b, 'idle');
    const last = ckit(['release']);
    assert.match(last.out, /^The queue is empty\.$/m);
    assert.doesNotMatch(last.out, /still at work|It changed/);
    assert.deepEqual(pids(), []);
    assert.equal(a.pid > 0, true);
  });

  test('takes out the session it is given, by the start of its id or by its number', async () => {
    const a = await session(A, 'auto');
    const b = await session(B, 'auto');
    const c = await session('cccccccc-0000-0000-0000-000000000000', 'auto');
    assert.equal(ckit(['release', 'bbbb']).code, 0);
    assert.deepEqual(pids(), [a.pid, c.pid]);
    const byNumber = ckit(['release', '3']);
    assert.match(byNumber.out, /^fix \(cccccccc\) is out of the queue/m);
    assert.deepEqual(pids(), [a.pid]);
    assert.equal(b.pid > 0, true);
  });

  test('takes out the session it is given by its name, or by the label the status prints', async () => {
    const named = (owner, name) =>
      fs.writeFileSync(owner.statusFile, JSON.stringify({ pid: owner.pid, name, status: 'busy' }));
    const a = await session(A, 'auto');
    const b = await session(B, 'auto');
    const c = await session('cccccccc-0000-0000-0000-000000000000', 'auto');
    named(a, 'report-detail');
    named(b, 'Report-List');
    named(c, 'checkout');
    const both = ckit(['release', 'report']);
    assert.equal(both.code, 1);
    assert.match(both.err, /"report" fits 2 sessions in the queue/);
    assert.equal(ckit(['release', 'report-l']).code, 0);
    assert.deepEqual(pids(), [a.pid, c.pid]);
    const pasted = ckit(['release', 'checkout (cccccccc)']);
    assert.match(pasted.out, /^checkout \(cccccccc\) is out of the queue/m);
    assert.deepEqual(pids(), [a.pid]);
    assert.equal(b.pid > 0, true);
  });

  test('does not take out its own session while that one waits for a place', async () => {
    const a = await session(A, 'auto');
    const b = await session(B, 'auto');
    const own = ckit(['release', 'bbbb'], { CLAUDE_SESSION_ID: B });
    assert.equal(own.code, 1);
    assert.match(
      own.err,
      /fix \(bbbbbbbb\) is this session and waits for a place: .* take out a session at work: fix \(aaaaaaaa\)$/m,
    );
    assert.deepEqual(pids(), [a.pid, b.pid]);
    // The session that holds the directory may take itself out.
    assert.equal(ckit(['release', 'aaaa'], { CLAUDE_SESSION_ID: A }).code, 0);
    assert.deepEqual(pids(), [b.pid]);
  });

  test('fails when it finds no session, or more than one', async () => {
    const empty = ckit(['release']);
    assert.equal(empty.code, 1);
    assert.match(empty.err, /^ckit queue: nobody is in the queue of this directory$/m);
    await session(A, 'auto');
    await session('aaaaaaab-0000-0000-0000-000000000000', 'auto');
    const missing = ckit(['release', 'ffff']);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /no session "ffff" in the queue/);
    const several = ckit(['release', 'aaaaaaa']);
    assert.equal(several.code, 1);
    assert.match(several.err, /"aaaaaaa" fits 2 sessions in the queue; give more of the id/);
    assert.equal(pids().length, 2);
  });
});

describe('ckit queue usage', () => {
  test('--help prints the usage and touches nothing', async () => {
    await session(A, 'auto');
    const help = ckit(['release', '--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit queue \[status\] \[--json\] \| release \[<session>\]/);
    assert.equal(pids().length, 1);
  });

  test('a call it cannot read is a usage error', async () => {
    await session(A, 'auto');
    const calls = [
      ['bogus'],
      ['--wat'],
      ['status', 'extra'],
      ['release', 'a', 'b'],
      ['release', '--json'],
    ];
    for (const args of calls) {
      const run = ckit(args);
      assert.equal(run.code, 2, args.join(' '));
      assert.match(run.err, /^ckit queue: .+\nusage: ckit queue/);
    }
    assert.equal(pids().length, 1);
  });
});
