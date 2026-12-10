// Run: node --test hooks/session-lanes-many.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-lanes-many-')));
const root = path.join(base, 'repo');
const remote = path.join(base, 'remote.git');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(sessions, { recursive: true });
const LETTERS = ['a', 'b', 'c', 'd', 'e'];
for (const letter of LETTERS)
  fs.writeFileSync(path.join(root, 'src', `${letter}.ts`), `export const x = '${letter}';\n`);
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
const four = JSON.stringify({ sessionQueue: { sideBySide: 4 } });
fs.writeFileSync(path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'), four);
const queue = await import('../src/lib/session-queue.mjs');
const { recordChanges, sessionDir } = await import('../src/lib/manifest.mjs');
const { QUEUE_DIR } = await import('../src/lib/root.mjs');

const hook = fileURLToPath(new URL('./session-queue.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));
// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
const ID = (letter) => `${letter.repeat(8)}-0000-0000-0000-000000000000`;
const children = [];
// A hook that a test left waiting keeps writing into the queue: each is known until it ended.
const hooks = new Map();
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
  for (const letter of LETTERS) fs.rmSync(sessionDir(ID(letter)), { recursive: true, force: true });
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
const claude = async (letter) => {
  const child = spawn(process.execPath, ['-e', SLEEP], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
  children.push(child);
  const id = ID(letter);
  const session = {
    id,
    letter,
    pid: child.pid,
    statusFile: path.join(sessions, `${child.pid}.json`),
  };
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
      name: `fix-${session.letter}`,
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
const fileOf = (session) => `src/${session.letter}.ts`;
const edit = (session, file = fileOf(session), extra = {}) =>
  event(session, 'PreToolUse', 'Edit', { file_path: path.join(root, file) }, extra);
const bash = (session, command, extra) => event(session, 'PreToolUse', 'Bash', { command }, extra);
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
const change = (session, file = fileOf(session), text = `// ${session.letter}\n`) => {
  fs.appendFileSync(path.join(root, file), text);
  recordChanges(session.id, [file]);
};
// Sessions at work, each on the file of its letter.
const team = async (letters) => {
  const all = [];
  for (const letter of letters) {
    const session = await claude(letter);
    assert.equal(denied(await call(session, edit(session))), false);
    all.push(session);
  }
  return all;
};
const SLOW = { env: { CLAUDE_KIT_QUEUE_WAIT_MS: '8000' } };
// Nobody watches this run, so what the session guard would ask the user waits like any call.
const ALONE = { env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } };

describe('four places: who works and who waits', () => {
  test('four sessions work at once, the fifth waits until one of them is done', async () => {
    const [a, b, c, d] = await team('abcd');
    assert.deepEqual(atWork(), [a.pid, b.pid, c.pid, d.pid]);
    const e = await claude('e');
    const back = await call(e, edit(e));
    assert.ok(denied(back));
    assert.match(
      reason(back),
      /^session queue: no place in this directory yet\. fix-a \(aaaaaaaa\) is at work; fix-b \(bbbbbbbb\) is at work; fix-c \(cccccccc\) is at work; fix-d \(dddddddd\) is at work\. This session is number 5 of 5 in the queue\./,
    );
    assert.deepEqual(atWork(), [a.pid, b.pid, c.pid, d.pid]);
    // One of the four is done and changed nothing that is left to commit.
    setStatus(b, 'idle');
    await pause(AFTER_STICKY_MS);
    const passed = await call(e, edit(e));
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /now works in this directory, next to fix-a \(aaaaaaaa\), fix-c \(cccccccc\) and fix-d \(dddddddd\)\./,
    );
    assert.deepEqual(atWork(), [a.pid, c.pid, d.pid, e.pid]);
  });

  test('a session is told once of those beside it, and of a newcomer in one line', async () => {
    const [a, b] = await team('ab');
    const c = await claude('c');
    assert.match(
      context(await call(c, edit(c))),
      /^session queue: fix-a \(aaaaaaaa\) and fix-b \(bbbbbbbb\) work in this directory at the same time\. A call on a file none of them changed in its open turn never waits;/,
    );
    assert.equal((await call(c, edit(c))).out, null);
    assert.match(
      context(await call(a, edit(a))),
      /^session queue: fix-b \(bbbbbbbb\) and fix-c \(cccccccc\) work in this directory at the same time\./,
    );
    const d = await claude('d');
    assert.equal(denied(await call(d, edit(d))), false);
    assert.match(
      context(await call(a, edit(a))),
      /^session queue: fix-d \(dddddddd\) works in this directory as well now\. The same holds for that session:/,
    );
    assert.equal((await call(a, edit(a))).out, null);
    // One that left and one that stayed are not named again in the same turn.
    setStatus(b, 'idle');
    assert.equal((await call(a, edit(a))).out, null);
    const next = context(await call(a, edit(a, fileOf(a), { prompt_id: 'prompt-2' })));
    assert.match(next, /^session queue: fix-[b-d] \(.*work in this directory at the same time\./);
  });
});

describe('four places: files of several open turns', () => {
  test('a call waits for every turn that holds one of its files, and names them', async () => {
    const [a, b, c] = await team('abc');
    change(a);
    change(b);
    const both = event(c, 'PreToolUse', 'Bash', { command: 'rm src/a.ts src/b.ts' });
    const back = await call(c, both);
    assert.ok(denied(back));
    assert.match(
      reason(back),
      /^session queue: not yet\. fix-a \(aaaaaaaa\) is at work and changed src\/a\.ts in the turn it is in; fix-b \(bbbbbbbb\) is at work and changed src\/b\.ts in the turn it is in; this call would change those files too\./,
    );
    await pause(AFTER_STICKY_MS);
    const waiting = start(c, both, SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(c)).length === 1));
    const [wait] = queue.liveWaits(ticketOf(c));
    assert.deepEqual([wait.for, wait.also], [ticketOf(a).seq, [ticketOf(b).seq]]);
    setStatus(a, 'idle');
    await pause(300);
    assert.ok(waiting.running());
    setStatus(b, 'idle');
    const passed = await waiting.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /this call waited \d+ s for fix-a \(aaaaaaaa\) and fix-b \(bbbbbbbb\), which changed src\/a\.ts, src\/b\.ts\./,
    );
  });

  test('three sessions that wait for a file of each other: the oldest call goes first', async () => {
    const [a, b, c] = await team('abc');
    for (const session of [a, b, c]) change(session);
    const second = start(b, edit(b, 'src/c.ts'), SLOW);
    const third = start(c, edit(c, 'src/a.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    assert.ok(await until(() => queue.liveWaits(ticketOf(c)).length === 1));
    const first = await call(a, edit(a, 'src/b.ts'), SLOW);
    assert.equal(denied(first), false);
    assert.match(
      context(first),
      /fix-b \(bbbbbbbb\) cannot go on before this session does, because sessions here wait for files of each other in a ring, while this call waits for src\/b\.ts of that one, so this call goes first\./,
    );
    await pause(300);
    assert.ok(second.running() && third.running());
    // The turn of the one that went first is over: the one that waited for it goes on.
    setStatus(a, 'idle');
    assert.equal(denied(await third.done), false);
    assert.ok(second.running());
    setStatus(c, 'idle');
    assert.equal(denied(await second.done), false);
    assert.deepEqual(ticketOf(b).data.turn.files, ['src/b.ts', 'src/c.ts']);
  });
});

describe('four places: a command that needs the directory to itself', () => {
  test('names every session it waits for, and gives way to their calls on its files', async () => {
    const [a, b, c] = await team('abc');
    change(c);
    const command = 'git switch -c feat/side';
    const back = await call(c, bash(c, command), ALONE);
    assert.ok(denied(back));
    assert.match(
      reason(back),
      /^session queue: not yet\. This command changes the branch or the whole working tree, so it runs only while this session is alone in the directory\. fix-a \(aaaaaaaa\) is at work; fix-b \(bbbbbbbb\) is at work\. .* it runs once those sessions are done and their work is committed and pushed,/,
    );
    await pause(AFTER_STICKY_MS);
    const waiting = start(c, bash(c, command), { env: { ...SLOW.env, ...ALONE.env } });
    assert.ok(await until(() => queue.liveWaits(ticketOf(c)).some((wait) => wait.wide)));
    // Its note names the first session only: the second one passes its file all the same.
    const passed = await call(b, edit(b, 'src/c.ts'), SLOW);
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /fix-c \(cccccccc\) waits for this session while this call waits/,
    );
    // Nobody new starts while it waits to be alone.
    const d = await claude('d');
    assert.ok(denied(await call(d, edit(d))));
    assert.deepEqual(atWork(), [a.pid, b.pid, c.pid]);
    assert.ok(waiting.running());
  });

  test('of three that want it at once, the later ones are told to go on without', async () => {
    const [a, b, c] = await team('abc');
    const command = 'git switch -c feat/side';
    const env = { ...SLOW.env, ...ALONE.env };
    const first = start(a, bash(a, command), { env });
    assert.ok(await until(() => queue.liveWaits(ticketOf(a)).some((wait) => wait.wide)));
    for (const later of [c, b]) {
      const back = await call(later, bash(later, command), { env });
      assert.ok(denied(back));
      assert.match(
        reason(back),
        /^session queue: this command needs the directory to itself, and fix-a \(aaaaaaaa\) waits for the same at this moment/,
      );
    }
    assert.ok(first.running());
  });
});

describe('four places: what a script changed', () => {
  const post = (session, command, id) =>
    event(session, 'PostToolUse', 'Bash', { command }, { tool_use_id: id });

  test('every session with a part in a file it changed is told', async () => {
    const [a, b, c] = await team('abc');
    change(a, 'src/a.ts', '// work of a\n');
    change(b, 'src/a.ts', '// work of b\n');
    const command = 'python3 tools/gen.py';
    const ran = await call(c, bash(c, command, { tool_use_id: 'toolu_many_1' }));
    assert.equal(denied(ran), false);
    fs.appendFileSync(path.join(root, 'src', 'a.ts'), '// generated\n');
    const ended = await call(c, post(c, command, 'toolu_many_1'), { script: guard });
    assert.equal(ended.code, 0, ended.err);
    const lines = ended.out.hookSpecificOutput.additionalContext.split('\n');
    for (const who of ['fix-a \\(aaaaaaaa\\)', 'fix-b \\(bbbbbbbb\\)'])
      assert.ok(
        lines.some((line) =>
          new RegExp(
            `^session queue: this command changed src/a\\.ts, which holds uncommitted changes of ${who}\\.`,
          ).test(line),
        ),
        lines.join('\n'),
      );
    for (const other of [a, b])
      assert.match(
        context(await call(other, bash(other, 'git status'))),
        /a command of fix-c \(cccccccc\) changed src\/a\.ts, which holds uncommitted changes of this session\./,
      );
  });
});

describe('four places: a wait where a user watches', () => {
  const TELL = { env: { CLAUDE_KIT_QUEUE_TELL_MS: '150', CLAUDE_KIT_QUEUE_WAIT_MS: '8000' } };
  const stop = (session) => ({
    hook_event_name: 'Stop',
    session_id: session.id,
    prompt_id: 'prompt-1',
  });

  test('the first wait for a file is short: the session is told to say whom it waits for', async () => {
    const [a, b] = await team('ab');
    change(a);
    const first = await call(b, edit(b, 'src/a.ts'), TELL);
    assert.ok(denied(first));
    assert.match(
      reason(first),
      /^session queue: this call waits for the end of another turn: fix-a \(aaaaaaaa\) is at work and changed src\/a\.ts in the turn it is in\. Tell the user so now in one line, in their language: whom this session waits for and why, and that `ckit queue release <session>` lets it pass/,
    );
    assert.equal(ticketOf(b).data.waitTold, 'prompt-1');
    // A turn that ends instead of the call is sent back, and the call then waits a whole slice.
    assert.equal((await call(b, stop(b))).out.decision, 'block');
    await pause(AFTER_STICKY_MS);
    const again = start(b, edit(b, 'src/a.ts'), TELL);
    await pause(600);
    assert.ok(again.running());
    setStatus(a, 'idle');
    assert.equal(denied(await again.done), false);
  });

  test('a session whose waiting call was stopped hears once what that call waited for', async () => {
    const [a, b] = await team('ab');
    change(a);
    start(b, edit(b, 'src/a.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    // The user pressed Esc: the hook ends without a word, and its note stays on the ticket.
    const [stopped, ended] = [...hooks].at(-1);
    stopped.kill('SIGKILL');
    await ended;
    assert.equal(queue.leftWaits(ticketOf(b)).length, 1);
    assert.match(
      context(await call(b, bash(b, 'git status'))),
      /session queue: a call of this session was stopped while it waited for fix-a \(aaaaaaaa\), which changed src\/a\.ts\. That call has not run\./,
    );
    assert.deepEqual(ticketOf(b).data.waits, {});
    assert.doesNotMatch(context(await call(b, bash(b, 'git status'))), /was stopped/);
  });

  test('the first wait for a place is short too, but not for a subagent', async () => {
    await team('abcd');
    const e = await claude('e');
    const first = await call(e, edit(e), TELL);
    assert.ok(denied(first));
    assert.match(
      reason(first),
      /^session queue: this call waits for a place in this directory: fix-a \(aaaaaaaa\) is at work; fix-b \(bbbbbbbb\) is at work; fix-c \(cccccccc\) is at work; fix-d \(dddddddd\) is at work\. Tell the user so now/,
    );
    assert.equal(ticketOf(e).data.waitTold, 'prompt-1');
    await pause(AFTER_STICKY_MS);
    const again = start(e, edit(e), TELL);
    const agent = { agent_id: 'agent-1', prompt_id: 'prompt-9' };
    const other = start(e, edit(e, fileOf(e), agent), TELL);
    await pause(600);
    assert.ok(again.running() && other.running());
  });

  test('where nobody ahead is at work the session says so at once, without a first wait', async () => {
    for (const session of await team('abcd')) {
      change(session);
      setStatus(session, 'idle');
    }
    const e = await claude('e');
    // A first wait would take five seconds here, and bring no place.
    const long = { env: { CLAUDE_KIT_QUEUE_TELL_MS: '5000', CLAUDE_KIT_QUEUE_WAIT_MS: '8000' } };
    const began = Date.now();
    const first = await call(e, edit(e), long);
    assert.ok(Date.now() - began < 3000);
    assert.ok(denied(first));
    assert.match(
      reason(first),
      /^session queue: this call waits for a place in this directory: fix-a \(aaaaaaaa\) is done, but 1 file it changed is not committed: src\/a\.ts; .*Tell the user so now/,
    );
    assert.equal(ticketOf(e).data.waitTold, 'prompt-1');
  });
});

describe('four places: the herdr pane of a session that waits', () => {
  // A stand-in for herdr that writes down how it was called.
  const stub = path.join(base, 'herdr-stub.cjs');
  const log = path.join(base, 'herdr.log');
  const record = `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`;
  fs.writeFileSync(stub, `#!/usr/bin/env node\n${record}\n`, { mode: 0o755 });
  const PANE = { HERDR_ENV: '1', HERDR_PANE_ID: 'p7', HERDR_BIN_PATH: stub };
  const IN_PANE = { env: { ...SLOW.env, ...PANE } };
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const applied = () => {
    const state = { version: 1, files: {}, decision: { answer: 'applied', at: '' } };
    fs.writeFileSync(path.join(vars.CLAUDE_KIT_STATE_DIR, 'herdr.json'), JSON.stringify(state));
    fs.rmSync(log, { force: true });
  };
  const HEAD = [
    'pane',
    'report-metadata',
    'p7',
    '--source',
    'ckit:claude-queue',
    '--agent',
    'claude',
  ];
  const LABEL = '⏳ queue · fix-a';

  test('says whom the call waits for, and no longer once the call went on', async () => {
    const [a, b] = await team('ab');
    change(a);
    applied();
    const waiting = start(b, edit(b, 'src/a.ts'), IN_PANE);
    assert.ok(await until(() => calls().length === 1));
    const [shown] = calls();
    assert.deepEqual(shown.slice(0, 7), HEAD);
    assert.deepEqual(shown.slice(9), [
      '--state-label',
      `working=${LABEL}`,
      '--state-label',
      `blocked=${LABEL}`,
    ]);
    assert.equal(typeof ticketOf(b).data.pane.pid, 'number');
    setStatus(a, 'idle');
    assert.equal(denied(await waiting.done), false);
    assert.deepEqual(calls()[1].slice(9), ['--clear-state-labels']);
    assert.ok(Number(calls()[1][8]) >= Number(shown[8]));
    assert.equal(ticketOf(b).data.pane, null);
  });

  test('the label of a hook that was stopped is taken off at the next call of the session', async () => {
    const [a, b] = await team('ab');
    change(a);
    applied();
    start(b, edit(b, 'src/a.ts'), IN_PANE);
    // The label is up and the hook has written down what it waits for.
    const waits = () => calls().length === 1 && queue.liveWaits(ticketOf(b)).length === 1;
    assert.ok(await until(waits));
    // The user pressed Esc: the hook ends without a word.
    const [stopped, ended] = [...hooks].at(-1);
    stopped.kill('SIGKILL');
    await ended;
    assert.equal(calls().length, 1);
    const next = await call(b, bash(b, 'git status'), { env: PANE });
    assert.match(context(next), /a call of this session was stopped while it waited for fix-a/);
    assert.deepEqual(calls().at(-1).slice(9), ['--clear-state-labels']);
    assert.equal(ticketOf(b).data.pane, null);
    // Outside a herdr pane, and without the profile, nothing is reported.
    fs.rmSync(log, { force: true });
    const plain = start(b, edit(b, 'src/a.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(b)).length === 1));
    assert.deepEqual(calls(), []);
    assert.ok(plain.running());
  });
});

describe('four places: ckit queue', () => {
  const bin = fileURLToPath(new URL('../bin/ckit', import.meta.url));
  const ckit = (args) => {
    const options = { cwd: root, env: process.env, encoding: 'utf8' };
    const run = spawnSync(process.execPath, [bin, 'queue', ...args], options);
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  test('says how many work side by side, and names everyone a call waits for', async () => {
    const [a, b, c] = await team('abc');
    change(a);
    change(b);
    const waiting = start(c, bash(c, 'rm src/a.ts src/b.ts'), SLOW);
    assert.ok(await until(() => queue.liveWaits(ticketOf(c)).length === 1));
    const shown = ckit(['status']);
    assert.equal(shown.code, 0, shown.err);
    const lines = shown.out.split('\n');
    assert.match(
      lines[0],
      /repo: four sessions work side by side; a fifth starts when a turn is over and its files are committed and pushed$/,
    );
    assert.match(
      lines[3],
      /^ {2}3 {2}fix-c \(cccccccc\) · acceptEdits · works here · is at work · waits for src\/a\.ts, src\/b\.ts of fix-a \(aaaaaaaa\) and fix-b \(bbbbbbbb\) · for \d+ s$/,
    );
    assert.equal(JSON.parse(ckit(['status', '--json']).out).sideBySide, 4);
    setStatus(a, 'idle');
    setStatus(b, 'idle');
    assert.equal(denied(await waiting.done), false);
  });

  test('release without a name takes a session only when just one at work is done', async () => {
    const [a, b, c] = await team('abc');
    for (const session of [a, b, c]) change(session);
    const none = ckit(['release']);
    assert.equal(none.code, 1);
    assert.match(
      none.err,
      /three sessions work here \(fix-a \(aaaaaaaa\), fix-b \(bbbbbbbb\), fix-c \(cccccccc\)\) and none of them is done: name the one to take out, `ckit queue release <session>`/,
    );
    setStatus(a, 'idle');
    setStatus(b, 'idle');
    const two = ckit(['release']);
    assert.equal(two.code, 1);
    assert.match(two.err, /three sessions work here .* and 2 of them are done: name the one/);
    const named = ckit(['release', 'fix-b']);
    assert.equal(named.code, 0, named.err);
    assert.deepEqual(atWork(), [a.pid, c.pid]);
    const one = ckit(['release']);
    assert.equal(one.code, 0, one.err);
    assert.deepEqual(atWork(), [c.pid]);
  });
});
