// Run: node --test hooks/session-lanes.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-lanes-hook-')));
const root = path.join(base, 'repo');
const remote = path.join(base, 'remote.git');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(sessions, { recursive: true });
const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
for (const file of FILES) fs.writeFileSync(path.join(root, file), `export const x = '${file}';\n`);
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
spawnSync('git', ['init', '-q', '--bare', remote]);
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('remote', 'add', 'origin', remote);
git('add', '.');
git('commit', '-q', '-m', 'init');
git('push', '-q', '-u', 'origin', 'work');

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
fs.mkdirSync(vars.CLAUDE_KIT_CONFIG_DIR, { recursive: true });
const sideBySide = JSON.stringify({ sessionQueue: { sideBySide: 2 } });
fs.writeFileSync(path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'), sideBySide);
const queue = await import('../src/lib/session-queue.mjs');
const { baselineFile, readAbsent, readManifest, recordChanges, sessionDir } =
  await import('../src/lib/manifest.mjs');
const { QUEUE_DIR } = await import('../src/lib/root.mjs');
const ledger = await import('../src/lib/ledger.mjs');
const text = await import('./session-queue-text.mjs');

const hook = fileURLToPath(new URL('./session-queue.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));
const bin = fileURLToPath(new URL('../bin/ckit', import.meta.url));
// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const C = 'cccccccc-0000-0000-0000-000000000000';
const children = [];
// A hook that a test left waiting keeps writing into the queue, and a `rmSync` of the queue
// beside it fails with ENOTEMPTY: every hook is known here until it has ended.
const hooks = new Map();
// The stand-ins and hooks of one test are over before the next one starts: a test run may have
// few processes, and the next test empties the folders they write to.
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
beforeEach(async () => {
  await endChildren();
  fs.rmSync(QUEUE_DIR, { recursive: true, force: true });
  for (const id of [A, B, C]) fs.rmSync(sessionDir(id), { recursive: true, force: true });
  git('checkout', '-q', 'work');
  git('reset', '-q', '--hard', 'origin/work');
  git('clean', '-fdq');
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A call that follows a "not yet" this closely gets the same answer without a wait of its own.
const AFTER_STICKY_MS = 300;
const until = async (check, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (check()) return true;
  return false;
};

// A process that stands in for a Claude Code session, with the status file Claude Code keeps.
const claude = async (id) => {
  const child = spawn(process.execPath, ['-e', SLEEP], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  const session = { id, pid: child.pid, statusFile: path.join(sessions, `${child.pid}.json`) };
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

const parse = (text) => (text.trim() ? JSON.parse(text) : null);
// Starts a hook and returns at once: `done` resolves when it ends.
const start = (session, input, { env, script = hook } = {}) => {
  const options = { cwd: root, env: { ...process.env, CLAUDE_PID: String(session.pid), ...env } };
  const child = spawn(process.execPath, [script], options);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  let over = false;
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      over = true;
      hooks.delete(child);
      resolve({ code, out: parse(out), err });
    });
  });
  hooks.set(child, done);
  child.stdin.end(JSON.stringify(input));
  return { done, running: () => !over };
};
const call = (session, input, options) => start(session, input, options).done;
const event = (session, name, tool, toolInput, extra = {}) => ({
  hook_event_name: name,
  session_id: session.id,
  tool_name: tool,
  tool_input: toolInput,
  permission_mode: 'acceptEdits',
  prompt_id: 'prompt-1',
  cwd: root,
  ...extra,
});
const edit = (session, file, extra) =>
  event(session, 'PreToolUse', 'Edit', { file_path: path.join(root, file) }, extra);
const bash = (session, command, extra) => event(session, 'PreToolUse', 'Bash', { command }, extra);
const stop = (session, extra = {}) => ({
  hook_event_name: 'Stop',
  session_id: session.id,
  prompt_id: 'prompt-1',
  ...extra,
});
const told = (result) => result.out?.hookSpecificOutput ?? null;
const context = (result) => told(result)?.additionalContext ?? '';
const denied = (result) => told(result)?.permissionDecision === 'deny';
const reason = (result) => told(result)?.permissionDecisionReason ?? '';
const ticketOf = (session) => queue.readQueue().find((ticket) => ticket.data.pid === session.pid);
const atWork = () =>
  queue
    .readQueue()
    .filter((ticket) => ticket.data.granted)
    .map((ticket) => ticket.data.pid);
// What a session's edit leaves behind: the file changed, and the session guard's record of it.
const change = (session, file, text = `// ${session.id[0]}\n`) => {
  fs.appendFileSync(path.join(root, file), text);
  recordChanges(session.id, [file]);
};
// Two sessions at work: the first on src/a.ts, the second on src/b.ts.
const pair = async () => {
  const a = await claude(A);
  const b = await claude(B);
  assert.equal((await call(a, edit(a, 'src/a.ts'))).out, null);
  assert.equal(denied(await call(b, edit(b, 'src/b.ts'))), false);
  return { a, b };
};
const SLOW = { env: { CLAUDE_KIT_QUEUE_WAIT_MS: '8000' } };

describe('side by side: two sessions in one directory', () => {
  test('sessions on different files both work at once and are told of each other', async () => {
    const a = await claude(A);
    const b = await claude(B);
    assert.equal((await call(a, edit(a, 'src/a.ts'))).out, null);
    const second = await call(b, edit(b, 'src/b.ts'));
    assert.equal(denied(second), false);
    assert.match(
      context(second),
      /^session queue: fix-a \(aaaaaaaa\) works in this directory at the same time\./,
    );
    assert.deepEqual(atWork(), [a.pid, b.pid]);
    // Each is told once in a turn, not at every call.
    assert.equal((await call(b, edit(b, 'src/b.ts'))).out, null);
    assert.match(context(await call(a, bash(a, 'npm test'))), /fix-b \(bbbbbbbb\) works in this/);
    assert.equal((await call(a, edit(a, 'src/a.ts'))).out, null);
    assert.deepEqual(ticketOf(a).data.turn.files, ['src/a.ts']);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts']);
    const next = await call(b, edit(b, 'src/b.ts', { prompt_id: 'prompt-2' }));
    assert.match(context(next), /works in this directory at the same time/);
  });

  test('a call on a file of the other open turn waits until that turn is over', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    const waiting = start(b, edit(b, 'src/a.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    assert.deepEqual(
      queue.liveWaits(ticketOf(b)).map((wait) => [wait.for, wait.files, wait.wide]),
      [[ticketOf(a).seq, ['src/a.ts'], false]],
    );
    await pause(200);
    assert.ok(waiting.running());
    // The turn is over: no commit is needed, and the other session keeps its place.
    setStatus(a, 'idle');
    const passed = await waiting.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /this call waited \d+ s for fix-a \(aaaaaaaa\), which changed src\/a\.ts\. Read it again/,
    );
    assert.deepEqual(atWork(), [a.pid, b.pid]);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts', 'src/a.ts']);
    assert.deepEqual(ticketOf(b).data.waits, {});
    assert.equal(ticketOf(b).data.blocked, undefined);
  });

  test('a wait that outlasts the slice comes back as "not yet", and other files still pass', async () => {
    const { a, b } = await pair();
    // This slice outlasts one look at the other session also where `ps` answers late: only a
    // hook that stays notes its wait, and the last call of this test tells of that wait.
    const slice = { env: { CLAUDE_KIT_QUEUE_WAIT_MS: '2500' } };
    const back = await call(b, edit(b, 'src/a.ts'), slice);
    assert.ok(denied(back));
    assert.match(
      reason(back),
      /^session queue: not yet\. fix-a \(aaaaaaaa\) is at work and changed src\/a\.ts in the turn it is in; this call would change it too\./,
    );
    assert.deepEqual(
      [ticketOf(b).data.denied.files, ticketOf(b).data.denied.wide],
      [['src/a.ts'], false],
    );
    // A directory stands for the files below it.
    assert.ok(denied(await call(b, bash(b, 'rm -rf src'))));
    await pause(AFTER_STICKY_MS);
    const other = await call(b, edit(b, 'src/c.ts'));
    assert.equal(denied(other), false);
    assert.doesNotMatch(context(other), /waited/);
    assert.ok(ticketOf(b).data.denied);
    // The turn may not end on a call that was held back; a second stop goes through.
    const sentBack = await call(b, stop(b));
    assert.equal(sentBack.out.decision, 'block');
    assert.match(sentBack.out.reason, /^session queue: a call of this turn was held back/);
    assert.equal((await call(b, stop(b, { stop_hook_active: true }))).out, null);
    setStatus(b, 'busy');
    setStatus(a, 'idle');
    const passed = await call(b, edit(b, 'src/a.ts'));
    assert.equal(denied(passed), false);
    assert.match(context(passed), /this call waited \d+ s for fix-a \(aaaaaaaa\)/);
    assert.equal(ticketOf(b).data.denied, undefined);
    assert.equal((await call(b, stop(b))).out, null);
  });

  test('a turn that is over holds no file, and a new one starts a new list', async () => {
    const { a, b } = await pair();
    setStatus(a, 'idle');
    assert.equal(denied(await call(b, edit(b, 'src/a.ts'))), false);
    setStatus(a, 'busy');
    // The first session is back with a new message: now it waits for the file in turn.
    const back = await call(a, edit(a, 'src/a.ts', { prompt_id: 'prompt-2' }));
    assert.ok(denied(back));
    assert.match(reason(back), /fix-b \(bbbbbbbb\) is at work and changed src\/a\.ts/);
    assert.deepEqual(ticketOf(a).data.turn, { id: 'prompt-2', files: [] });
    const own = await call(a, edit(a, 'src/c.ts', { prompt_id: 'prompt-2' }));
    assert.equal(denied(own), false);
  });

  test('a subagent adds to the list of the turn it works for', async () => {
    const { a, b } = await pair();
    const agent = { agent_id: 'agent-1', prompt_id: 'prompt-0' };
    assert.equal((await call(a, edit(a, 'src/c.ts', agent))).out, null);
    assert.deepEqual(ticketOf(a).data.turn, {
      id: 'prompt-1',
      files: ['src/a.ts', 'src/c.ts'],
      times: ticketOf(a).data.turn.times,
    });
    assert.ok(denied(await call(b, edit(b, 'src/c.ts', agent))));
  });

  test('two sessions that wait for a file of each other: the older one goes first', async () => {
    const { a, b } = await pair();
    const first = start(a, edit(a, 'src/b.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(a)).length === 1));
    const second = start(b, edit(b, 'src/a.ts'), SLOW);
    const passed = await first.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /fix-b \(bbbbbbbb\) waits for this session while this call waits for src\/b\.ts of that one, so this call goes first\./,
    );
    await pause(200);
    assert.ok(second.running());
    setStatus(a, 'idle');
    const later = await second.done;
    assert.equal(denied(later), false);
    assert.match(context(later), /this call waited \d+ s for fix-a/);
  });

  test('a session the user attends to never waits, and its files still count', async () => {
    const { a, b } = await pair();
    const attended = await call(b, edit(b, 'src/a.ts', { permission_mode: 'default' }));
    assert.equal(denied(attended), false);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts', 'src/a.ts']);
    assert.ok(denied(await call(a, edit(a, 'src/b.ts'))));
  });

  test('a call that only looks or commits never waits', async () => {
    const { b } = await pair();
    const lines = [
      'git status --short',
      'git add src/b.ts && git commit -m "fix: x" -- src/b.ts && git push',
      'git restore --staged -- src/b.ts',
      'ckit queue',
    ];
    for (const command of lines)
      assert.equal(denied(await call(b, bash(b, command))), false, command);
    const outside = await call(b, edit(b, '../elsewhere.ts'));
    assert.equal(outside.out, null);
  });
});

describe('side by side: a third session', () => {
  test('waits for a place until one of the two is done and its work is pushed', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    const c = await claude(C);
    assert.equal((await call(c, bash(c, 'git log --oneline -3'))).out, null);
    assert.equal(ticketOf(c), undefined);
    const held = await call(c, edit(c, 'src/c.ts'));
    assert.ok(denied(held));
    assert.match(
      reason(held),
      /^session queue: no place in this directory yet\. fix-a \(aaaaaaaa\) is at work; fix-b \(bbbbbbbb\) is at work\. This session is number 3 of 3 in the queue\./,
    );
    assert.deepEqual(atWork(), [a.pid, b.pid]);
    // The turn may not end while the session waits for its place.
    assert.equal((await call(c, stop(c))).out.decision, 'block');
    setStatus(c, 'busy');
    setStatus(a, 'idle');
    await pause(AFTER_STICKY_MS);
    const still = await call(c, edit(c, 'src/c.ts'));
    assert.match(
      reason(still),
      /fix-a \(aaaaaaaa\) is done, but 1 file it changed is not committed: src\/a\.ts; fix-b/,
    );
    git('commit', '-q', '-am', 'a');
    git('push', '-q');
    await pause(AFTER_STICKY_MS);
    const placed = await call(c, edit(c, 'src/c.ts'));
    assert.equal(denied(placed), false);
    assert.match(
      context(placed),
      /^session queue: this session waited \d+ s for fix-a \(aaaaaaaa\), fix-b \(bbbbbbbb\) and now works in this directory, next to fix-b \(bbbbbbbb\)\. Files changed in the meantime: src\/a\.ts\./,
    );
    assert.deepEqual(atWork(), [b.pid, c.pid]);
    assert.match(context(await call(b, edit(b, 'src/b.ts'))), /fix-c \(cccccccc\) works in this/);
  });

  test('the sessions at work are told once in a turn that another one waits', async () => {
    const { a } = await pair();
    const c = await claude(C);
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
    const note = context(await call(a, edit(a, 'src/a.ts')));
    assert.match(note, /fix-b \(bbbbbbbb\) works in this directory at the same time/);
    assert.match(note, /1 other session waits for a place in this directory/);
    assert.equal((await call(a, edit(a, 'src/a.ts'))).out, null);
    change(a, 'src/a.ts');
    const line = (await call(a, stop(a))).out;
    assert.match(
      line.systemMessage,
      /^ckit queue: 1 session waits for a place here, and this one leaves 1 file not committed: src\/a\.ts\./,
    );
  });
});

describe('side by side: a command that needs the directory to itself', () => {
  const post = (session, command, id) =>
    event(session, 'PostToolUse', 'Bash', { command }, { tool_use_id: id });
  // A git write nobody asked for and an install are questions for the user. In a run that
  // nobody watches there is nobody to answer, and the call waits like any other.
  const ALONE = { env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } };
  const SLOW_ALONE = { env: { ...SLOW.env, ...ALONE.env } };

  test('what the session guard asks the user is asked at once, without the wait', async () => {
    const { b } = await pair();
    const asked = await call(b, bash(b, 'git switch -c feat/side'));
    assert.equal(told(asked).permissionDecision, 'ask');
    assert.match(
      reason(asked),
      /\nsession queue: this command would wait: fix-a \(aaaaaaaa\) [^\n]*\. With your yes it runs now, without that wait, and it changes the branch or the whole working tree under the session at work here\.$/,
    );
    assert.equal(ticketOf(b).data.denied, undefined);
    assert.deepEqual(queue.liveWaits(ticketOf(b)), []);
    // A session without a place is asked as well, and holds no ticket for that call.
    const c = await claude(C);
    const third = await call(c, bash(c, 'git pull'));
    assert.equal(told(third).permissionDecision, 'ask');
    assert.match(
      reason(third),
      /\nsession queue: this command would wait: [^\n]*fix-a \(aaaaaaaa\)/,
    );
    assert.equal(ticketOf(c), undefined);
    // An edit is no question of the guard: it waits for its place.
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
  });

  test('waits until the session is alone, and nobody starts beside it meanwhile', async () => {
    const { a, b } = await pair();
    const command = 'git switch -c feat/side';
    const wide = bash(b, command, { tool_use_id: 'toolu_wide_1' });
    const back = await call(b, wide, ALONE);
    assert.ok(denied(back));
    assert.match(
      reason(back),
      /^session queue: not yet\. This command changes the branch or the whole working tree, so it runs only while this session is alone in the directory\. fix-a \(aaaaaaaa\) is at work\./,
    );
    assert.equal(ticketOf(b).data.denied.wide, true);
    const c = await claude(C);
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
    // The first session is done and has nothing to commit: its place stays empty for now.
    setStatus(a, 'idle');
    await pause(AFTER_STICKY_MS);
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
    assert.deepEqual(atWork(), [b.pid]);
    const ran = await call(b, wide, ALONE);
    assert.equal(denied(ran), false);
    assert.equal(typeof ticketOf(b).data.wide.at, 'number');
    await pause(AFTER_STICKY_MS);
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
    // The command is over: the session guard tells the queue, and the third session starts.
    const ended = await call(b, post(b, command, 'toolu_wide_1'), { script: guard });
    assert.deepEqual([ended.code, ended.out], [0, null]);
    assert.equal(ticketOf(b).data.wide, undefined);
    await pause(AFTER_STICKY_MS);
    assert.equal(denied(await call(c, edit(c, 'src/c.ts'))), false);
    assert.deepEqual(atWork(), [b.pid, c.pid]);
  });

  test('an install into the project waits as well, a file wait gives way to it', async () => {
    const { a, b } = await pair();
    const install = start(b, bash(b, 'npm ci'), SLOW_ALONE);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).some((wait) => wait.wide)));
    // The other session cannot end its turn while it waits for this one: it goes first.
    const passed = await call(a, edit(a, 'src/b.ts'));
    assert.equal(denied(passed), false);
    assert.match(context(passed), /so this call goes first/);
    assert.ok(install.running());
    setStatus(a, 'idle');
    assert.equal(denied(await install.done), false);
  });

  test('two that want it at once: the later one is told to go on without', async () => {
    const { a, b } = await pair();
    const first = start(a, bash(a, 'git pull'), SLOW_ALONE);
    assert.ok(await until(() => queue.liveWaits(ticketOf(a)).some((wait) => wait.wide)));
    const second = await call(b, bash(b, 'git stash'), SLOW_ALONE);
    assert.ok(denied(second));
    assert.match(
      reason(second),
      /^session queue: this command needs the directory to itself, and fix-a \(aaaaaaaa\) waits for the same at this moment/,
    );
    assert.equal(ticketOf(b).data.denied, undefined);
    assert.equal((await call(b, stop(b))).out, null);
    setStatus(b, 'idle');
    assert.equal(denied(await first.done), false);
  });
});

describe('side by side: what a script changed', () => {
  const post = (session, command, id) =>
    event(session, 'PostToolUse', 'Bash', { command }, { tool_use_id: id });
  const watchFile = (id) => path.join(QUEUE_DIR, 'watch', `${id}.json`);

  test("is recorded for its session, and both are told when it was the other one's work", async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts', '// work of a\n');
    const before = fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8');
    const command = 'python3 tools/gen.py';
    const ran = await call(b, bash(b, command, { tool_use_id: 'toolu_gen_1' }));
    assert.equal(denied(ran), false);
    assert.ok(fs.existsSync(watchFile('toolu_gen_1')));
    // What the script did: it rewrote a file of the other session, a clean file and made a new one.
    fs.appendFileSync(path.join(root, 'src', 'a.ts'), '// generated\n');
    fs.appendFileSync(path.join(root, 'src', 'c.ts'), '// generated\n');
    fs.writeFileSync(path.join(root, 'src', 'new.ts'), 'export {};\n');
    const ended = await call(b, post(b, command, 'toolu_gen_1'), { script: guard });
    assert.equal(ended.code, 0, ended.err);
    assert.equal(
      ended.out.hookSpecificOutput.additionalContext,
      'session queue: this command changed src/a.ts, which holds uncommitted changes of fix-a (aaaaaaaa). If it was not meant to touch that work, tell the user. That session is told to read it again.',
    );
    assert.deepEqual(readManifest(B).sort(), ['src/a.ts', 'src/c.ts', 'src/new.ts']);
    assert.equal(fs.readFileSync(baselineFile(B, 'src/a.ts'), 'utf8'), before);
    assert.equal(
      fs.readFileSync(baselineFile(B, 'src/c.ts'), 'utf8'),
      "export const x = 'src/c.ts';\n",
    );
    assert.ok(readAbsent(B).has('src/new.ts'));
    assert.deepEqual(ticketOf(b).data.turn.files.sort(), [
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/new.ts',
    ]);
    assert.equal(fs.existsSync(watchFile('toolu_gen_1')), false);
    assert.equal(fs.existsSync(path.join(QUEUE_DIR, 'watch', 'toolu_gen_1')), false);
    const note = context(await call(a, bash(a, 'git status')));
    assert.match(
      note,
      /a command of fix-b \(bbbbbbbb\) changed src\/a\.ts, which holds uncommitted changes of this session\. Read it again before the next edit\./,
    );
    assert.doesNotMatch(context(await call(a, bash(a, 'git status'))), /a command of/);
  });

  test('the ledger tells the change of the script from the work it was made in', async () => {
    const { a, b } = await pair();
    const file = path.join(root, 'src', 'a.ts');
    const head = fs.readFileSync(file, 'utf8');
    change(a, 'src/a.ts', '// work of a\n');
    const command = 'python3 tools/gen.py';
    assert.equal(denied(await call(b, bash(b, command, { tool_use_id: 'toolu_gen_2' }))), false);
    fs.writeFileSync(file, `// generated\n${head}// work of a\n`);
    await call(b, post(b, command, 'toolu_gen_2'), { script: guard });
    const owners = () => ledger.read('src/a.ts').parts.map((part) => part.by);
    assert.deepEqual(owners(), [[A], [B]]);
    assert.equal(String(ledger.onlyPart('src/a.ts', A).content), `${head}// work of a\n`);
    assert.equal(String(ledger.onlyPart('src/a.ts', B).content), `// generated\n${head}`);
    // The first session comes back to its file once the turn of the other one is over.
    setStatus(b, 'idle');
    assert.equal(denied(await call(a, edit(a, 'src/a.ts'))), false);
    assert.deepEqual(owners(), [[A], [B], [A]]);
    fs.appendFileSync(file, '// more of a\n');
    const mine = `${head}// work of a\n// more of a\n`;
    assert.equal(String(ledger.onlyPart('src/a.ts', A).content), mine);
    // A script of the first session changes the file once more: no part is added for it.
    setStatus(a, 'busy');
    assert.equal(denied(await call(a, bash(a, command, { tool_use_id: 'toolu_gen_3' }))), false);
    fs.appendFileSync(file, '// script of a\n');
    await call(a, post(a, command, 'toolu_gen_3'), { script: guard });
    assert.deepEqual(owners(), [[A], [B], [A]]);
    assert.equal(String(ledger.onlyPart('src/a.ts', A).content), `${mine}// script of a\n`);
    assert.equal(String(ledger.onlyPart('src/a.ts', B).content), `// generated\n${head}`);
  });

  test('what the other session changed in the meantime stays its own', async () => {
    const { a, b } = await pair();
    const command = 'npm test';
    assert.equal(denied(await call(b, bash(b, command, { tool_use_id: 'toolu_t_1' }))), false);
    // While the tests run, the other session edits its file and the session guard records it.
    assert.equal(denied(await call(a, edit(a, 'src/a.ts'))), false);
    change(a, 'src/a.ts');
    const ended = await call(b, post(b, command, 'toolu_t_1'), { script: guard });
    assert.deepEqual([ended.code, ended.out], [0, null]);
    assert.deepEqual(readManifest(B), []);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts']);
  });

  test('nothing is watched while a session works alone', async () => {
    const a = await claude(A);
    assert.equal((await call(a, bash(a, 'npm test', { tool_use_id: 'toolu_alone' }))).out, null);
    assert.equal(fs.existsSync(watchFile('toolu_alone')), false);
  });

  test('a watch that cannot be read costs nothing: the files of the line are recorded', async () => {
    const { b } = await pair();
    const command = 'echo hi > src/out.txt';
    assert.equal(denied(await call(b, bash(b, command, { tool_use_id: 'toolu_bad_1' }))), false);
    fs.writeFileSync(watchFile('toolu_bad_1'), '{ not json');
    fs.writeFileSync(path.join(root, 'src', 'out.txt'), 'hi\n');
    const ended = await call(b, post(b, command, 'toolu_bad_1'), { script: guard });
    assert.deepEqual([ended.code, ended.out], [0, null]);
    assert.deepEqual(readManifest(B), ['src/out.txt']);
  });
});

describe('side by side: ckit draft put', () => {
  const post = (session, command, id) =>
    event(session, 'PostToolUse', 'Bash', { command }, { tool_use_id: id });
  const ckit = (session, ...args) =>
    spawnSync(process.execPath, [bin, 'draft', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_SESSION_ID: session.id },
    });

  test('waits for a file of the other open turn, then goes in on top of its change', async () => {
    const { a, b } = await pair();
    const file = path.join(root, 'src', 'a.ts');
    const head = fs.readFileSync(file, 'utf8');
    const pad = path.join(base, 'pad');
    // Taking a file and editing its copy wait for nobody.
    const take = `ckit draft take src/a.ts --to ${pad}`;
    assert.equal((await call(b, bash(b, take))).out, null);
    assert.equal(ckit(b, 'take', 'src/a.ts', '--to', pad).status, 0);
    assert.equal(
      (await call(b, edit(b, path.relative(root, path.join(pad, 'src/a.ts'))))).out,
      null,
    );
    fs.writeFileSync(path.join(pad, 'src', 'a.ts'), `// draft of b\n${head}`);
    change(a, 'src/a.ts', '// work of a\n');
    const command = 'ckit draft put';
    const waiting = start(b, bash(b, command, { tool_use_id: 'toolu_put_1' }), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    assert.deepEqual(
      queue.liveWaits(ticketOf(b)).map((wait) => wait.files),
      [['src/a.ts']],
    );
    setStatus(a, 'idle');
    const passed = await waiting.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /this call waited \d+ s for fix-a \(aaaaaaaa\), which changed src\/a\.ts/,
    );
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts', 'src/a.ts']);
    // The command itself: the change of the other session is kept below the draft's.
    const ran = ckit(b, 'put');
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(
      ran.stdout,
      /merged: src\/a\.ts changed since the take, in other places than the draft\. The changes of session aaaaaaaa are kept \(line (\d+) of the file now\)/,
    );
    // Its line is the last one: below the line of the draft and what the file held before.
    assert.equal(Number(/\(line (\d+) /.exec(ran.stdout)[1]), head.split('\n').length + 1);
    assert.equal(fs.readFileSync(file, 'utf8'), `// draft of b\n${head}// work of a\n`);
    await call(b, post(b, command, 'toolu_put_1'), { script: guard });
    assert.ok(readManifest(B).includes('src/a.ts'));
    assert.deepEqual(
      ledger.read('src/a.ts').parts.map((part) => part.by),
      [[A], [B]],
    );
    assert.equal(String(ledger.onlyPart('src/a.ts', B).content), `// draft of b\n${head}`);
    assert.equal(String(ledger.onlyPart('src/a.ts', A).content), `${head}// work of a\n`);
  });
});

describe('side by side: ckit verify', () => {
  test('knows whose uncommitted file it checks along, and whether that session is at work', async () => {
    const { othersWork } = await import('../src/verify/others.mjs');
    const { b } = await pair();
    change(b, 'src/b.ts');
    const others = await othersWork(A);
    assert.deepEqual(others.files, [path.join(root, 'src', 'b.ts')]);
    assert.deepEqual(others.of('src/b.ts'), { label: 'fix-b (bbbbbbbb)', open: true });
    setStatus(b, 'idle');
    assert.equal((await othersWork(A)).of('src/b.ts').open, false);
  });
});

describe('side by side: what the user is told at the end of a turn', () => {
  test('files that hold the changes of two sessions are counted, with the way to commit one', () => {
    const pending = { kind: 'uncommitted', files: ['src/a.ts', 'src/b.ts'] };
    assert.equal(
      text.waitersLeft(1, pending, ['src/a.ts']),
      'ckit queue: 1 session waits for a place here, and this one leaves 2 files not committed: src/a.ts, src/b.ts. One of them also holds changes of another session: `ckit stage` puts the part of one session alone into a commit. Ask it to commit and push, do it yourself, or let the next session start with `ckit queue release`.',
    );
    assert.match(text.waitersLeft(2, pending, pending.files), /\. 2 of them also hold changes of/);
    assert.doesNotMatch(text.waitersLeft(2, { ...pending, kind: 'unpushed' }), /also hold/);
  });

  test('the line of a session whose file the other one changed too', async () => {
    const { a, b } = await pair();
    const c = await claude(C);
    // This hook waits for a place until the test is over.
    start(c, edit(c, 'src/c.ts'), SLOW);
    assert.ok(await until(() => Boolean(ticketOf(c))));
    // Both sessions change src/a.ts, as the session guard would have recorded it.
    const file = path.join(root, 'src', 'a.ts');
    const head = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, `${head}// a\n`);
    recordChanges(A, ['src/a.ts']);
    const before = path.join(base, 'before-b');
    fs.copyFileSync(file, before);
    ledger.open('src/a.ts', B, [A], before);
    fs.writeFileSync(file, `// b\n${head}// a\n`);
    recordChanges(B, ['src/a.ts']);
    setStatus(a, 'idle');
    const ended = await call(a, stop(a));
    assert.match(
      ended.out.systemMessage,
      /leaves 1 file not committed: src\/a\.ts\. One of them also holds changes of another session: `ckit stage`/,
    );
    setStatus(b, 'idle');
  });
});

describe('side by side: ckit queue', () => {
  const ckit = (args, extra = {}) => {
    const options = { cwd: root, env: { ...process.env, ...extra }, encoding: 'utf8' };
    const run = spawnSync(process.execPath, [bin, 'queue', ...args], options);
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  test('shows who works here, on what, and who waits for whom', async () => {
    const { a, b } = await pair();
    const c = await claude(C);
    assert.ok(denied(await call(c, edit(c, 'src/c.ts'))));
    const waiting = start(b, edit(b, 'src/a.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    const shown = ckit(['status']);
    assert.equal(shown.code, 0, shown.err);
    const lines = shown.out.split('\n');
    assert.match(
      lines[0],
      /^session queue of .*repo: two sessions work side by side; a third starts when a turn is over and its files are committed and pushed$/,
    );
    assert.match(
      lines[1],
      /^ {2}1 {2}fix-a \(aaaaaaaa\) · acceptEdits · works here · is at work · in its turn: src\/a\.ts · for \d+ s$/,
    );
    assert.match(
      lines[2],
      /^ {2}2 {2}fix-b \(bbbbbbbb\) · acceptEdits · works here · is at work · waits for src\/a\.ts of fix-a \(aaaaaaaa\) · for \d+ s$/,
    );
    assert.match(
      lines[3],
      /^ {2}3 {2}fix-c \(cccccccc\) · acceptEdits · waits for a free place · in the queue for \d+ s$/,
    );
    const json = JSON.parse(ckit(['status', '--json']).out);
    assert.equal(json.sideBySide, 2);
    assert.deepEqual(
      json.tickets.map((row) => [row.holds, row.turnFiles, row.waitsFor]),
      [
        [true, ['src/a.ts'], null],
        [true, ['src/b.ts'], { session: 'fix-a (aaaaaaaa)', files: ['src/a.ts'], alone: false }],
        [false, [], null],
      ],
    );
    setStatus(a, 'idle');
    await waiting.done;
  });

  test('release without a name takes the one session at work that is done', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    const neither = ckit(['release']);
    assert.equal(neither.code, 1);
    assert.match(
      neither.err,
      /two sessions work here \(fix-a \(aaaaaaaa\), fix-b \(bbbbbbbb\)\) and neither is done: name the one to take out, `ckit queue release <session>`/,
    );
    setStatus(a, 'idle');
    const one = ckit(['release']);
    assert.equal(one.code, 0, one.err);
    assert.deepEqual(atWork(), [b.pid]);
  });
});

describe('side by side: commands at the same time, and commands the user is asked about', () => {
  const post = (session, command, id) =>
    event(session, 'PostToolUse', 'Bash', { command }, { tool_use_id: id });
  const watchFile = (id) => path.join(QUEUE_DIR, 'watch', `${id}.json`);
  const asks = (result) => told(result)?.permissionDecision === 'ask';
  // As if the commands of these calls had started that long ago.
  const age = (ms, ...ids) => {
    for (const id of ids) {
      const noted = JSON.parse(fs.readFileSync(watchFile(id), 'utf8'));
      fs.writeFileSync(watchFile(id), JSON.stringify({ ...noted, at: noted.at - ms }));
    }
  };
  // A commit nobody asked for is a question for the user; the script behind it may write anything.
  const ASKED = 'git commit -q -m "chore: wip" && sed -i s/x/y/ src/a.ts';

  test('a file both commands may have changed is recorded for both, and ckit stage leaves it out', async () => {
    const { a, b } = await pair();
    const [first, second] = ['npm run codemod', 'python3 tools/gen.py'];
    assert.equal(denied(await call(a, bash(a, first, { tool_use_id: 'toolu_j_a' }))), false);
    assert.equal(denied(await call(b, bash(b, second, { tool_use_id: 'toolu_j_b' }))), false);
    // Both have run for a minute when the file changes: neither is short beside the other.
    age(60_000, 'toolu_j_a', 'toolu_j_b');
    fs.appendFileSync(path.join(root, 'src', 'c.ts'), '// generated\n');
    const ended = await call(b, post(b, second, 'toolu_j_b'), { script: guard });
    assert.equal(ended.code, 0, ended.err);
    assert.equal(
      context(ended),
      'session queue: a command of fix-a (aaaaaaaa) ran at the same time as this one, and src/c.ts changed while both ran: which of the two made the change cannot be told, so the file is recorded for both sessions. `ckit stage` leaves it out: name it in your reply, because the user decides who commits it (`git add <file>`).',
    );
    const last = await call(a, post(a, first, 'toolu_j_a'), { script: guard });
    assert.match(
      context(last),
      /^session queue: a command of fix-b \(bbbbbbbb\) ran at the same time as this one, and src\/c\.ts changed while both ran/,
    );
    assert.deepEqual([readManifest(A), readManifest(B)], [['src/c.ts'], ['src/c.ts']]);
    const owners = ledger.read('src/c.ts').parts.map((part) => part.by);
    assert.deepEqual(owners, [[B, A]]);
    for (const id of [A, B]) assert.equal(ledger.onlyPart('src/c.ts', id).why, 'joint');
    const args = [bin, 'stage', '--dry-run', '--session', A];
    const staged = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    assert.match(
      `${staged.stdout}${staged.stderr}`,
      /left out: src\/c\.ts: a part of it was changed by this session and session bbbbbbbb together/,
    );
  });

  test('what a command changed that ran on the yes of the user is recorded', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    assert.ok(asks(await call(b, bash(b, ASKED, { tool_use_id: 'toolu_ask_1' }))));
    assert.ok(fs.existsSync(watchFile('toolu_ask_1')));
    // The user said yes: the command ran, and a hook of the commit wrote one more file.
    fs.appendFileSync(path.join(root, 'src', 'a.ts'), '// sed\n');
    fs.writeFileSync(path.join(root, 'src', 'new.ts'), 'export {};\n');
    const ended = await call(b, post(b, ASKED, 'toolu_ask_1'), { script: guard });
    assert.equal(ended.code, 0, ended.err);
    assert.deepEqual(readManifest(B).sort(), ['src/a.ts', 'src/new.ts']);
    assert.equal(fs.existsSync(watchFile('toolu_ask_1')), false);
  });

  test('a session without a place that is asked has its command watched as well', async () => {
    await pair();
    const c = await claude(C);
    const command = 'git commit -q -m "chore: wip" && python3 tools/gen.py';
    assert.ok(asks(await call(c, bash(c, command, { tool_use_id: 'toolu_ask_c' }))));
    assert.equal(ticketOf(c), undefined);
    fs.writeFileSync(path.join(root, 'src', 'new.ts'), 'export {};\n');
    const ended = await call(c, post(c, command, 'toolu_ask_c'), { script: guard });
    assert.equal(ended.code, 0, ended.err);
    assert.deepEqual(readManifest(C), ['src/new.ts']);
  });

  test('the watch of a call the user said no to goes at the next call and at the end of the turn', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    assert.ok(asks(await call(b, bash(b, ASKED, { tool_use_id: 'toolu_no_1' }))));
    assert.ok(fs.existsSync(watchFile('toolu_no_1')));
    // No command ran, so no end of it is ever reported.
    await call(b, edit(b, 'src/b.ts'));
    assert.equal(fs.existsSync(watchFile('toolu_no_1')), false);
    assert.ok(asks(await call(b, bash(b, ASKED, { tool_use_id: 'toolu_no_2' }))));
    assert.ok(fs.existsSync(watchFile('toolu_no_2')));
    await call(b, stop(b));
    assert.equal(fs.existsSync(watchFile('toolu_no_2')), false);
  });

  test('the watch of a command the user stopped goes with the interrupt, which ends the turn', async () => {
    const { a, b } = await pair();
    change(a, 'src/a.ts');
    const ran = await call(b, bash(b, 'python3 tools/gen.py', { tool_use_id: 'toolu_esc_1' }));
    assert.equal(denied(ran), false);
    assert.ok(fs.existsSync(watchFile('toolu_esc_1')));
    assert.equal(ticketOf(b).data.closed, undefined);
    // Claude Code reports no end of a call that was stopped, and runs no Stop hook either.
    const interrupt = { hook_event_name: 'Interrupt', source: 'user', reason: 'stop' };
    assert.equal((await call(b, stop(b, interrupt))).out, null);
    assert.equal(fs.existsSync(watchFile('toolu_esc_1')), false);
    assert.equal(typeof ticketOf(b).data.closed, 'number');
  });

  test('the sessions beside a command that changed the branch on the yes of the user are told', async () => {
    const { a, b } = await pair();
    const command = 'git switch -c feat/side';
    assert.ok(asks(await call(b, bash(b, command, { tool_use_id: 'toolu_w_1' }))));
    const ended = await call(b, post(b, command, 'toolu_w_1'), { script: guard });
    assert.deepEqual([ended.code, ended.out], [0, null]);
    assert.match(
      context(await call(a, bash(a, 'git status'))),
      /session queue: a command of fix-b \(bbbbbbbb\) that changes the branch or the whole working tree ran with the user's yes while this session was at work\. Look at `git status`/,
    );
    assert.doesNotMatch(context(await call(a, bash(a, 'git status'))), /ran with the user's yes/);
  });
});
