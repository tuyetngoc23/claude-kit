// Run: node --test hooks/session-queue.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-hook-')));
const root = path.join(base, 'repo');
const remote = path.join(base, 'remote.git');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(path.join(root, 'trees', 'fix', 'src'), { recursive: true });
fs.mkdirSync(sessions, { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
fs.writeFileSync(path.join(root, '.gitignore'), 'trees/\n');
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
spawnSync('git', ['init', '-q', '--bare', remote]);
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('remote', 'add', 'origin', remote);
git('add', '.');
git('commit', '-q', '-m', 'init');
git('push', '-q', '-u', 'origin', 'work');
// A worktree below the root is a checkout of its own.
fs.writeFileSync(path.join(root, 'trees', 'fix', '.git'), 'gitdir: elsewhere\n');

// ckit reads its root and its state directory once, when its modules load.
const vars = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_KIT_SESSION_QUEUE: '',
  CLAUDE_CONFIG_DIR: path.join(base, 'claude'),
  CLAUDE_CODE_SESSION_ATTENDED: '1',
  CLAUDE_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '',
  // One look at the queue every 50 ms; a call that waits comes back after 700 ms.
  CLAUDE_KIT_QUEUE_POLL_MS: '50',
  CLAUDE_KIT_QUEUE_WAIT_MS: '700',
};
Object.assign(process.env, vars);
// These tests are about sessions that take turns; session-lanes.test.mjs has the ones side by side.
fs.mkdirSync(vars.CLAUDE_KIT_CONFIG_DIR, { recursive: true });
const pinned = JSON.stringify({ sessionQueue: { sideBySide: 1 } });
fs.writeFileSync(path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'), pinned);
const queue = await import('../src/lib/session-queue.mjs');
const { QUEUE_DIR } = await import('../src/lib/root.mjs');
const { recordChanges } = await import('../src/lib/manifest.mjs');
const { readRequest } = await import('../src/lib/git-request.mjs');
const { queued, toolResult, typed, writeTranscript } =
  await import('../src/lib/transcript-fixture.mjs');

const hook = fileURLToPath(new URL('./session-queue.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));
const bin = fileURLToPath(new URL('../bin/ckit', import.meta.url));
// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
const PIPED = ['pipe', 'ignore', 'ignore'];
const children = [];
// A hook that a test left waiting keeps writing into the queue, and a `rmSync` of the queue
// beside it fails with ENOTEMPTY: every hook is known here until it has ended.
const hooks = new Map();
// The stand-ins and hooks of one test are over before the next one starts: a test run may have
// few processes, and the next test empties the folder they write to.
const endChildren = async () => {
  children.splice(0).forEach((child) => child.kill());
  const left = [...hooks];
  for (const [child] of left) child.kill('SIGKILL');
  await Promise.all(left.map(([, done]) => done.catch(() => null)));
};
after(async () => {
  await endChildren();
  fs.rmSync(base, { recursive: true, force: true });
});
// The whole queue folder goes, not the tickets alone: a hook that was ended may leave its gate.
beforeEach(async () => {
  await endChildren();
  fs.rmSync(QUEUE_DIR, { recursive: true, force: true });
  git('checkout', '-q', '--', '.');
});

const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A call that follows a "not yet" this closely gets the same answer without a wait of its own.
const AFTER_STICKY_MS = 300;
const until = async (check, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (check()) return true;
  return false;
};

// A process that stands in for a Claude Code session, with the status file Claude Code keeps.
const claude = async (id, { parent = null, withChild = false } = {}) => {
  const session = { id, pid: parent?.grandchild };
  if (!parent) {
    // With `withChild` it starts a process of its own: a Claude started from its shell.
    const nested = `const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP)}], { stdio: ${JSON.stringify(PIPED)} });
      console.log(child.pid);`;
    const code = `${withChild ? nested : 'console.log(0);'}\n${SLEEP}`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(child);
    const line = await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
    });
    Object.assign(session, { pid: child.pid, grandchild: Number(String(line).trim()), child });
  }
  session.statusFile = path.join(sessions, `${session.pid}.json`);
  setStatus(session, 'busy');
  return session;
};
// The time lies a second ahead, so it is later than any ticket written before.
const setStatus = (session, status) =>
  fs.writeFileSync(
    session.statusFile,
    JSON.stringify({
      pid: session.pid,
      sessionId: session.id,
      name: `fix-${session.id[0]}`,
      status,
      statusUpdatedAt: Date.now() + 1000,
    }),
  );
const ended = (session) =>
  new Promise((resolve) => {
    session.child.on('exit', resolve);
    session.child.kill();
  });

const envOf = (session, extra) => ({ ...process.env, CLAUDE_PID: String(session.pid), ...extra });
const parse = (text) => (text.trim() ? JSON.parse(text) : null);
// Starts a hook and returns at once: `done` resolves when it ends.
const start = (session, input, { env, script = hook } = {}) => {
  const child = spawn(process.execPath, [script], { cwd: root, env: envOf(session, env) });
  const at = Date.now();
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  let over = false;
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      over = true;
      hooks.delete(child);
      resolve({ code, signal, out: parse(out), err, ms: Date.now() - at });
    });
  });
  hooks.set(child, done);
  child.stdin.end(JSON.stringify(input));
  return { child, done, running: () => !over };
};
const call = (session, input, options) => start(session, input, options).done;
const before = (session, tool, toolInput, extra = {}) => ({
  hook_event_name: 'PreToolUse',
  session_id: session.id,
  tool_name: tool,
  tool_input: toolInput,
  permission_mode: 'acceptEdits',
  prompt_id: 'prompt-1',
  cwd: root,
  ...extra,
});
const edit = (session, file = 'src/a.ts', extra) =>
  before(session, 'Edit', { file_path: path.join(root, file) }, extra);
const bash = (session, command, extra) => before(session, 'Bash', { command }, extra);
const stop = (session, extra = {}) => ({
  hook_event_name: 'Stop',
  session_id: session.id,
  prompt_id: 'prompt-1',
  ...extra,
});
const told = (result) => result.out?.hookSpecificOutput ?? null;
const pids = () => queue.readQueue().map((ticket) => ticket.data.pid);
const ticketOf = (session) => queue.readQueue().find((ticket) => ticket.data.pid === session.pid);
// The first session edits a file and so takes the directory.
const holding = async (options) => {
  const session = await claude(A, options);
  assert.equal((await call(session, edit(session))).out, null);
  return session;
};

describe('session queue: who takes a place', () => {
  test('the first session runs at once and holds the directory', async () => {
    const a = await claude(A);
    const first = await call(a, edit(a));
    assert.deepEqual([first.code, first.out, first.err], [0, null, '']);
    const [ticket] = queue.readQueue();
    assert.deepEqual(
      [ticket.data.pid, ticket.data.sessions, ticket.data.mode],
      [a.pid, [A], 'acceptEdits'],
    );
    assert.equal(typeof ticket.data.granted.at, 'number');
    assert.equal((await call(a, bash(a, 'npm test'))).out, null);
    assert.equal(queue.readQueue().length, 1);
  });

  test('a call that only looks takes no place and never waits', async () => {
    const b = await claude(B);
    for (const command of ['git status --short', 'grep -rn foo src | head -3', 'ckit queue'])
      assert.equal((await call(b, bash(b, command))).out, null, command);
    assert.deepEqual(pids(), []);
    const a = await holding();
    const looks = [
      bash(b, 'git log --oneline -3'),
      bash(b, 'git add src/a.ts && git commit -m "fix: x" -- src/a.ts && git push'),
      edit(b, '../elsewhere.ts'),
      edit(b, 'trees/fix/src/a.ts'),
      before(b, 'Read', { file_path: path.join(root, 'src', 'a.ts') }),
    ];
    for (const input of looks) {
      const result = await call(b, input);
      assert.deepEqual([result.code, result.out], [0, null], JSON.stringify(input.tool_input));
    }
    assert.deepEqual(pids(), [a.pid]);
  });

  test('a session the user attends to does not queue, a headless run does', async () => {
    const a = await holding();
    const b = await claude(B);
    for (const mode of ['default', 'plan'])
      assert.equal((await call(b, edit(b, 'src/a.ts', { permission_mode: mode }))).out, null);
    assert.deepEqual(pids(), [a.pid]);
    const headless = { env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } };
    const plan = await call(b, edit(b, 'src/a.ts', { permission_mode: 'plan' }), headless);
    assert.equal(plan.out, null);
    const run = await call(b, edit(b, 'src/a.ts', { permission_mode: 'default' }), headless);
    assert.equal(told(run).permissionDecision, 'deny');
    assert.deepEqual(pids(), [a.pid, b.pid]);
  });

  test('a waiting session that the user takes over leaves the queue and runs', async () => {
    const a = await holding();
    const b = await claude(B);
    assert.equal(told(await call(b, edit(b))).permissionDecision, 'deny');
    assert.deepEqual(pids(), [a.pid, b.pid]);
    assert.equal((await call(b, edit(b, 'src/a.ts', { permission_mode: 'default' }))).out, null);
    assert.deepEqual(pids(), [a.pid]);
  });

  test('a Claude started from the shell of the session that holds the directory passes', async () => {
    const a = await holding({ withChild: true });
    const nested = await claude(B, { parent: a });
    const result = await call(nested, bash(nested, 'npm test'), {
      env: { CLAUDE_CODE_SESSION_ATTENDED: '0' },
    });
    assert.deepEqual([result.code, result.out], [0, null]);
    assert.deepEqual(pids(), [a.pid]);
  });

  test('a line the session guard refuses anyway is not worth a place', async () => {
    const a = await holding();
    const b = await claude(B);
    const result = await call(b, bash(b, 'ckit herdr apply --colors "$MODE"'));
    assert.deepEqual([result.code, result.out], [0, null]);
    assert.deepEqual(pids(), [a.pid]);
  });

  test('a line the session guard asks the user about is asked at once', async () => {
    const a = await holding();
    const b = await claude(B);
    const asked = told(await call(b, bash(b, 'git pull')));
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(
      asked.permissionDecisionReason,
      /\nsession queue: this command would wait: [^\n]*\. With your yes it runs now, without that wait\.$/,
    );
    assert.deepEqual(pids(), [a.pid]);
    // In a run that nobody watches there is nobody to answer: there it waits.
    const alone = { env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } };
    assert.equal(told(await call(b, bash(b, 'git pull'), alone)).permissionDecision, 'deny');
  });

  test('switched off, nobody waits', async () => {
    const a = await holding();
    const b = await claude(B);
    const off = { env: { CLAUDE_KIT_SESSION_QUEUE: 'off' } };
    assert.equal((await call(b, edit(b), off)).out, null);
    const config = path.join(base, 'off.json');
    fs.writeFileSync(config, JSON.stringify({ sessionQueue: { enabled: false } }));
    assert.equal((await call(b, edit(b), { env: { CLAUDE_KIT_CONFIG: config } })).out, null);
    assert.deepEqual(pids(), [a.pid]);
  });

  test('input it cannot read holds nothing back', async () => {
    const a = await claude(A);
    const child = spawn(process.execPath, [hook], { cwd: root, env: envOf(a) });
    const code = new Promise((resolve) => child.on('close', resolve));
    child.stdin.end('not json');
    assert.equal(await code, 0);
  });
});

describe('session queue: waiting', () => {
  const long = { env: { CLAUDE_KIT_QUEUE_WAIT_MS: '20000' } };

  test('the second session starts when the first is done and its work is pushed', async () => {
    const a = await holding();
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 2;\n');
    recordChanges(A, ['src/a.ts']);
    const b = await claude(B);
    const waiting = start(b, edit(b), long);
    await pause(400);
    assert.equal(waiting.running(), true, 'waits while the first session works');
    setStatus(a, 'idle');
    await pause(1500);
    assert.equal(waiting.running(), true, 'waits while the file is not committed');
    git('commit', '-q', '-m', 'change', '--', 'src/a.ts');
    await pause(1500);
    assert.equal(waiting.running(), true, 'waits while the commit is not pushed');
    git('push', '-q', 'origin', 'work');
    const result = await waiting.done;
    assert.equal(result.code, 0, result.err);
    const answer = told(result);
    assert.equal(answer.permissionDecision, undefined);
    assert.match(
      answer.additionalContext,
      /^session queue: this session waited \d+ s for fix-a \(aaaaaaaa\) and now holds this directory\. Files changed in the meantime: src\/a\.ts\. Read a file again before you edit it/,
    );
    assert.deepEqual(pids(), [b.pid]);
    assert.equal(typeof ticketOf(b).data.granted.at, 'number');
  });

  test('under "turn" the end of the turn is enough', async () => {
    const config = path.join(base, 'turn.json');
    fs.writeFileSync(config, JSON.stringify({ sessionQueue: { release: 'turn' } }));
    const env = { ...long.env, CLAUDE_KIT_CONFIG: config };
    const a = await holding();
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 3;\n');
    recordChanges(A, ['src/a.ts']);
    const b = await claude(B);
    const waiting = start(b, edit(b), { env });
    // Not a fixed pause: where `ps` answers late, the hook has not looked at the queue by then.
    assert.equal(await until(() => ticketOf(b)?.data.ahead), true);
    assert.equal(waiting.running(), true);
    setStatus(a, 'idle');
    const result = await waiting.done;
    assert.match(told(result).additionalContext, /waited \d+ s for fix-a/);
    assert.deepEqual(pids(), [b.pid]);
  });

  test('a git write that waited is judged in the turn its transcript tells', async () => {
    const config = path.join(base, 'turn.json');
    fs.writeFileSync(config, JSON.stringify({ sessionQueue: { release: 'turn' } }));
    const a = await holding();
    const b = await claude(B);
    // The turn of B began without a word about git; "commit when done" was typed into it.
    const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'fix it', session_id: B };
    await call(b, { ...prompt, prompt_id: 'prompt-1', cwd: root }, { script: guard });
    const transcript = path.join(base, 'claude', 'projects', '-queue', `${B}.jsonl`);
    const typedInto = queued('prompt-2', 'commit when done');
    writeTranscript(transcript, [typed('prompt-1', 'fix it'), toolResult('prompt-1'), typedInto]);
    const turn = { prompt_id: 'prompt-2', transcript_path: transcript };
    const line = bash(b, 'echo 5 > src/b.ts && git add src/b.ts', turn);
    const waiting = start(b, line, { env: { ...long.env, CLAUDE_KIT_CONFIG: config } });
    assert.equal(await until(() => ticketOf(b)?.data.ahead), true);
    assert.equal(waiting.running(), true);
    setStatus(a, 'idle');
    const answer = told(await waiting.done);
    assert.match(answer.additionalContext, /waited \d+ s for fix-a/);
    assert.equal(answer.permissionDecision, undefined);
    assert.equal(readRequest(B, { promptId: 'prompt-2' }).requested, true);
  });

  test('a session whose process ended is passed at once', async () => {
    const a = await holding();
    const b = await claude(B);
    await ended(a);
    const result = await call(b, edit(b), long);
    assert.deepEqual([result.code, result.out], [0, null]);
    assert.deepEqual(pids(), [b.pid]);
  });

  test('after a while the call comes back as "not yet" and the session keeps its place', async () => {
    const a = await holding();
    const b = await claude(B);
    const result = await call(b, edit(b));
    assert.equal(result.ms >= 700, true);
    const answer = told(result);
    assert.equal(answer.permissionDecision, 'deny');
    assert.match(
      answer.permissionDecisionReason,
      /^session queue: not this session's turn yet\. fix-a \(aaaaaaaa\) is at work\. This session is number 2 of 2 in the queue\. This is a wait, not a refusal, and it can come back many times over hours: make the same call again each time, at once,/,
    );
    assert.match(answer.permissionDecisionReason, /`ckit queue release`/);
    assert.deepEqual(pids(), [a.pid, b.pid]);
    const denied = ticketOf(b).data.denied;
    assert.equal(denied.prompt, 'prompt-1');
    // The next call of the same message does not wait once more.
    const sibling = await call(b, edit(b, 'src/b.ts'), {
      env: { CLAUDE_KIT_QUEUE_POLL_MS: '500', CLAUDE_KIT_QUEUE_WAIT_MS: '20000' },
    });
    assert.equal(told(sibling).permissionDecision, 'deny');
    assert.deepEqual(ticketOf(b).data.denied, denied);
    // A later call waits again and writes a new note.
    await pause(250);
    const again = await call(b, edit(b));
    assert.equal(told(again).permissionDecision, 'deny');
    assert.equal(ticketOf(b).data.denied.at > denied.at, true);
    assert.equal(ticketOf(b).seq, 2);
  });

  test('`ckit queue release` lets the next session start', async () => {
    const a = await holding();
    const b = await claude(B);
    const waiting = start(b, bash(b, 'npm test'), long);
    assert.equal(await until(() => ticketOf(b)?.data.ahead), true);
    assert.equal(waiting.running(), true);
    const released = spawnSync(process.execPath, [bin, 'queue', 'release'], {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
    });
    assert.equal(released.status, 0, released.stderr);
    assert.match(released.stdout, /^fix-a \(aaaaaaaa\) is out of the queue/);
    const result = await waiting.done;
    assert.match(told(result).additionalContext, /waited \d+ s for fix-a \(aaaaaaaa\)/);
    assert.deepEqual(pids(), [b.pid]);
    // The session that was taken out joins again behind the others with its next call.
    assert.equal(told(await call(a, edit(a))).permissionDecision, 'deny');
    assert.deepEqual(pids(), [b.pid, a.pid]);
  });

  test('a hook that is stopped ends without a word and the place stays', async () => {
    const a = await holding();
    const b = await claude(B);
    const waiting = start(b, edit(b), long);
    assert.equal(await until(() => ticketOf(b)?.data.ahead), true);
    waiting.child.kill('SIGTERM');
    const result = await waiting.done;
    assert.deepEqual([result.signal, result.out], ['SIGTERM', null]);
    assert.deepEqual(pids(), [a.pid, b.pid]);
  });

  test('a hook whose own Claude process is gone ends by itself', async () => {
    await holding();
    const b = await claude(B);
    const waiting = start(b, edit(b), long);
    assert.equal(await until(() => ticketOf(b)?.data.ahead), true);
    await ended(b);
    const result = await waiting.done;
    assert.deepEqual([result.code, result.out], [0, null]);
  });
});

describe('session queue: what the sessions are told', () => {
  const TELL = { CLAUDE_KIT_QUEUE_TELL_MS: '150', CLAUDE_KIT_QUEUE_WAIT_MS: '8000' };

  test('where a user watches, the first wait of a turn is short and names who is ahead', async () => {
    const a = await holding();
    const b = await claude(B);
    const first = told(await call(b, edit(b), { env: TELL }));
    assert.equal(first.permissionDecision, 'deny');
    assert.match(
      first.permissionDecisionReason,
      /^session queue: this call waits for its turn in this directory: fix-a \(aaaaaaaa\) is at work\. Tell the user so now in one line, in their language: whom this session waits for and why, and that `ckit queue release <session>` lets it pass/,
    );
    assert.equal(ticketOf(b).data.waitTold, 'prompt-1');
    // A turn that ends instead of the call is sent back, and the call then waits a whole slice.
    assert.equal((await call(b, stop(b))).out.decision, 'block');
    await pause(AFTER_STICKY_MS);
    const again = start(b, edit(b), { env: TELL });
    await pause(600);
    assert.ok(again.running());
    setStatus(a, 'idle');
    assert.equal(told(await again.done)?.permissionDecision, undefined);
  });

  test('a headless run and a subagent wait for a whole slice at once', async () => {
    await holding();
    const b = await claude(B);
    const alone = { env: { ...TELL, CLAUDE_CODE_SESSION_ATTENDED: '0' } };
    const headless = start(b, edit(b), alone);
    const agent = start(b, edit(b, 'src/a.ts', { agent_id: 'agent-1' }), { env: TELL });
    await pause(700);
    assert.ok(headless.running() && agent.running());
  });

  test('the session that others wait for hears it once in a turn', async () => {
    const a = await holding();
    const b = await claude(B);
    await call(b, edit(b));
    const first = told(await call(a, edit(a)));
    assert.match(
      first.additionalContext,
      /^session queue: 1 other session waits for this directory\..* commit and push your files when the work is done\. If it did not, do not commit on your own/,
    );
    assert.equal(first.permissionDecision, undefined);
    assert.equal((await call(a, bash(a, 'npm test'))).out, null);
    const next = await call(a, edit(a, 'src/a.ts', { prompt_id: 'prompt-2' }));
    assert.match(told(next).additionalContext, /1 other session waits/);
    // A subagent is not the one to commit.
    const agent = await call(
      a,
      edit(a, 'src/a.ts', { prompt_id: 'prompt-3', agent_id: 'agent-1' }),
    );
    assert.equal(agent.out, null);
  });

  test('the user hears at the end of a turn that others wait for uncommitted work', async () => {
    const a = await holding();
    const b = await claude(B);
    await call(b, edit(b));
    assert.equal((await call(a, stop(a))).out, null, 'nothing was changed yet');
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 4;\n');
    recordChanges(A, ['src/a.ts']);
    const before = ticketOf(a).mtimeMs;
    const result = await call(a, stop(a));
    assert.deepEqual(Object.keys(result.out), ['systemMessage']);
    assert.match(
      result.out.systemMessage,
      /^ckit queue: 1 session waits for this one, which leaves 1 file not committed: src\/a\.ts\. Ask it to commit and push, do it yourself, or let the next session start with `ckit queue release`\.$/,
    );
    assert.equal(typeof ticketOf(a).data.closed, 'number');
    assert.equal(Math.abs(ticketOf(a).mtimeMs - before) < 2, true);
    git('commit', '-q', '-m', 'change', '--', 'src/a.ts');
    assert.match((await call(a, stop(a))).out.systemMessage, /1 file committed but not pushed/);
    git('push', '-q', 'origin', 'work');
    assert.equal((await call(a, stop(a))).out, null);
    const failure = await call(a, stop(a, { hook_event_name: 'StopFailure' }));
    assert.equal(failure.out, null);
    assert.equal((await call(a, stop(a, { agent_id: 'agent-1' }))).out, null);
  });

  test('an interrupt ends the turn as well: it is marked, and nothing is said or sent back', async () => {
    const a = await holding();
    const b = await claude(B);
    await call(b, edit(b));
    for (const session of [a, b]) {
      assert.equal(ticketOf(session).data.closed, undefined);
      const before = ticketOf(session).mtimeMs;
      const interrupt = { hook_event_name: 'Interrupt', source: 'user', reason: 'stop' };
      assert.equal((await call(session, stop(session, interrupt))).out, null);
      assert.equal(typeof ticketOf(session).data.closed, 'number');
      assert.equal(Math.abs(ticketOf(session).mtimeMs - before) < 2, true);
    }
  });

  test('a waiting session that stops is sent back once for each "not yet"', async () => {
    await holding();
    const b = await claude(B);
    assert.equal((await call(b, stop(b))).out, null, 'no ticket, nothing to say');
    await call(b, edit(b));
    const sent = (await call(b, stop(b))).out;
    assert.equal(sent.decision, 'block');
    assert.match(sent.reason, /^session queue: this session still waits for its turn/);
    const again = stop(b, { stop_hook_active: true });
    assert.equal((await call(b, again)).out, null, 'it made no call in between');
    await pause(AFTER_STICKY_MS);
    await call(b, edit(b));
    assert.equal((await call(b, again)).out.decision, 'block', 'a new "not yet"');
    assert.equal((await call(b, again)).out, null);
    assert.equal((await call(b, stop(b, { prompt_id: 'prompt-2' }))).out, null);
  });

  test('the git request of a turn outlives a stop that is sent back', async () => {
    await holding();
    const b = await claude(B);
    const asks = { hook_event_name: 'UserPromptSubmit', prompt: 'fix it, then commit and push' };
    const prompt = { ...asks, session_id: B, prompt_id: 'prompt-1', cwd: root };
    await call(b, prompt, { script: guard });
    const asked = () => readRequest(B, { promptId: 'prompt-1' }).requested;
    assert.equal(asked(), true);
    await call(b, edit(b));
    await call(b, stop(b), { script: guard });
    assert.equal(asked(), true, 'the stop is sent back, so the turn goes on');
    // From here the guard asks after the queue has marked the same stop.
    await call(b, stop(b));
    const again = stop(b, { stop_hook_active: true });
    await pause(AFTER_STICKY_MS);
    await call(b, edit(b));
    assert.equal((await call(b, again)).out.decision, 'block');
    await call(b, again, { script: guard });
    assert.equal(asked(), true, 'a new "not yet" sends it back again');
    assert.equal((await call(b, again)).out, null);
    await call(b, again, { script: guard });
    assert.equal(asked(), false, 'the turn is over');
  });
});

describe('session queue: wiring', () => {
  const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
  const wired = (event) =>
    hooks[event].flatMap(({ matcher, hooks: list }) =>
      list
        .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/session-queue.mjs')))
        .map((entry) => ({ matcher, ...entry })),
    );

  test('the plugin runs the hook before shell and edit calls and at the end of a turn', () => {
    assert.deepEqual(
      Object.keys(hooks).filter((event) => wired(event).length),
      ['Stop', 'StopFailure', 'Interrupt', 'PreToolUse'],
    );
    assert.deepEqual(
      wired('PreToolUse').map(({ matcher, onFailure = 'continue' }) => [matcher, onFailure]),
      [
        // A hook that is stopped while a shell call waits must not let the call run out of turn.
        ['Bash|PowerShell', 'block'],
        // Edits are not blocked: a queue that is broken has to stay repairable from the session.
        ['Edit|Write|MultiEdit|NotebookEdit', 'continue'],
      ],
    );
  });

  test('a call may wait for hours, the end of a turn may not', () => {
    for (const entry of wired('PreToolUse')) {
      // The longest wait in one piece is sessionQueue.waitMinutes at its limit of 715 minutes.
      assert.equal(entry.timeout > 715 * 60, true);
      assert.equal(entry.async, undefined);
      assert.match(entry.statusMessage, /turn/);
    }
    const ends = ['Stop', 'StopFailure', 'Interrupt'].map((event) =>
      wired(event).map(({ timeout, async: background, onFailure }) => [
        timeout,
        background,
        onFailure,
      ]),
    );
    const brief = [[5, undefined, undefined]];
    assert.deepEqual(ends, [[[15, undefined, undefined]], brief, brief]);
  });
});
