// Run: node --test hooks/other-checkout.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// `repo` is where the sessions start, `clone` another clone of the same remote.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-other-checkout-')));
const root = path.join(base, 'repo');
const clone = path.join(base, 'clone');
const foreign = path.join(base, 'foreign');
const remote = path.join(base, 'remote.git');
const sessions = path.join(base, 'claude', 'sessions');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(path.join(foreign, 'src'), { recursive: true });
fs.mkdirSync(sessions, { recursive: true });
const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
for (const file of FILES) fs.writeFileSync(path.join(root, file), `export const x = '${file}';\n`);
const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const identify = (dir) => {
  git(dir, 'config', 'user.email', 'fixture@example.com');
  git(dir, 'config', 'user.name', 'fixture');
};
spawnSync('git', ['init', '-q', '--bare', remote]);
git(root, 'init', '-q', '-b', 'work');
identify(root);
git(root, 'remote', 'add', 'origin', remote);
git(root, 'add', '.');
git(root, 'commit', '-q', '-m', 'init');
git(root, 'push', '-q', '-u', 'origin', 'work');
spawnSync('git', ['clone', '-q', '-b', 'work', remote, clone]);
identify(clone);
git(foreign, 'init', '-q', '-b', 'work');
git(foreign, 'remote', 'add', 'origin', path.join(base, 'elsewhere.git'));

// ckit reads its root and its state directory once, when its modules load.
const vars = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_KIT_SESSION_QUEUE: '',
  CLAUDE_KIT_AWAY_FROM: '',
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
const config = { sessionQueue: { sideBySide: 2 }, policy: { otherCheckouts: 'clones' } };
fs.writeFileSync(path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));
// The same config with the switch as the kit ships it.
const IGNORE = path.join(base, 'ignore.json');
fs.writeFileSync(IGNORE, JSON.stringify({ policy: { otherCheckouts: 'ignore' } }));
const { projectHash, STATE_DIR } = await import('../src/lib/root.mjs');
const { readRequest } = await import('../src/lib/git-request.mjs');

const hook = fileURLToPath(new URL('./session-queue.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));
// Lives as long as the process that started it: its input closes when that one ends.
const SLEEP = "process.stdin.on('end', () => process.exit(0)).resume();";
const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
const C = 'cccccccc-0000-0000-0000-000000000000';
const children = [];
// A hook that a test left waiting keeps writing into a queue: each one is known until it ended.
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
  fs.rmSync(path.join(STATE_DIR, 'projects'), { recursive: true, force: true });
  for (const dir of [root, clone]) {
    git(dir, 'checkout', '-q', 'work');
    git(dir, 'reset', '-q', '--hard', 'origin/work');
    git(dir, 'clean', '-fdq');
  }
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
// Starts a hook of a session that started in `from` and returns at once.
const start = (session, input, { env, script = hook, from = root } = {}) => {
  const own = { ...process.env, CLAUDE_KIT_ROOT: from, CLAUDE_PID: String(session.pid), ...env };
  const child = spawn(process.execPath, [script], { cwd: from, env: own });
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
      resolve({ code, raw: out, out: parse(out), err });
    });
  });
  hooks.set(child, done);
  child.stdin.end(JSON.stringify({ cwd: from, ...input }));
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
  ...extra,
});
const edit = (session, dir, file, extra) =>
  event(session, 'PreToolUse', 'Edit', { file_path: path.join(dir, file) }, extra);
const bash = (session, command, extra) => event(session, 'PreToolUse', 'Bash', { command }, extra);
const after_ = (input) => ({ ...input, hook_event_name: 'PostToolUse' });
const stop = (session, extra = {}) => ({
  hook_event_name: 'Stop',
  session_id: session.id,
  permission_mode: 'acceptEdits',
  prompt_id: 'prompt-1',
  ...extra,
});
const told = (result) => result.out?.hookSpecificOutput ?? null;
const context = (result) => told(result)?.additionalContext ?? '';
const denied = (result) => told(result)?.permissionDecision === 'deny';
const reason = (result) => told(result)?.permissionDecisionReason ?? '';

// What ckit keeps for a directory, read from its files: this process has `repo` as its root.
const stateOf = (dir) => path.join(STATE_DIR, 'projects', projectHash(dir));
const ticketsOf = (dir) => {
  const folder = path.join(stateOf(dir), 'queue', 'tickets');
  let names = [];
  try {
    names = fs.readdirSync(folder).filter((name) => /^\d+\.json$/.test(name));
  } catch {
    return [];
  }
  return names
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
    .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
};
const ticketOf = (dir, session) => ticketsOf(dir).find((ticket) => ticket.pid === session.pid);
const waitsOf = (dir, session) => Object.values(ticketOf(dir, session)?.waits ?? {});
const atWork = (dir) =>
  ticketsOf(dir)
    .filter((ticket) => ticket.granted)
    .map((ticket) => ticket.pid);
const manifestOf = (dir, id) => {
  try {
    const text = fs.readFileSync(path.join(stateOf(dir), 'sessions', id, 'files.txt'), 'utf8');
    return text.split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
// One edit of a session as the three hooks see it: the queue, the guard, the change, the guard.
const change = async (session, dir, file, options) => {
  const input = edit(session, dir, file);
  const queued = await call(session, input, options);
  await call(session, input, { ...options, script: guard });
  fs.appendFileSync(path.join(dir, file), `// ${session.id[0]}\n`);
  const recorded = await call(session, after_(input), { ...options, script: guard });
  return { queued, recorded };
};
const SLOW = { env: { CLAUDE_KIT_QUEUE_WAIT_MS: '8000' } };
const there = clone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('a session that works in another clone of its repository', () => {
  test('an edit there takes a place in the queue of the clone and is recorded in its state', async () => {
    const a = await claude(A);
    const { queued, recorded } = await change(a, clone, 'src/a.ts');
    assert.equal(queued.raw, '');
    assert.equal(recorded.raw, '');
    assert.deepEqual(
      ticketsOf(clone).map((ticket) => [ticket.pid, Boolean(ticket.granted), ticket.turn.files]),
      [[a.pid, true, ['src/a.ts']]],
    );
    assert.deepEqual(manifestOf(clone, A), ['src/a.ts']);
    const kept = path.join(stateOf(clone), 'sessions', A, 'base', 'src', 'a.ts');
    assert.equal(fs.readFileSync(kept, 'utf8'), "export const x = 'src/a.ts';\n");
    assert.equal(fs.readFileSync(path.join(stateOf(clone), 'root'), 'utf8').trim(), clone);
    // Where the session started, it has no place and no record.
    assert.deepEqual(ticketsOf(root), []);
    assert.deepEqual(manifestOf(root, A), []);
  });

  test('a call on a file of another open turn there waits until that turn is over', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    const beside = await call(b, edit(b, clone, 'src/b.ts'));
    assert.match(
      context(beside),
      new RegExp(
        `^session queue \\(${there}\\): fix-a \\(aaaaaaaa\\) works there at the same time\\.`,
      ),
    );
    assert.deepEqual(atWork(clone), [a.pid, b.pid]);
    const waiting = start(b, edit(b, clone, 'src/a.ts'), SLOW);
    assert.ok(await until(() => waitsOf(clone, b).length === 1));
    assert.deepEqual(waitsOf(clone, b)[0].files, ['src/a.ts']);
    await pause(200);
    assert.equal(waiting.running(), true);
    // A call on a file where the session started is not held back by that wait.
    assert.equal((await call(b, edit(b, root, 'src/c.ts'))).raw, '');
    setStatus(a, 'idle');
    const passed = await waiting.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      new RegExp(
        `^session queue \\(${there}\\): this call waited .* for fix-a \\(aaaaaaaa\\), which changed src/a\\.ts\\.`,
      ),
    );
    assert.deepEqual(waitsOf(clone, b), []);
  });

  test('a wait there that outlasts its slice comes back as "not yet", with the clone named', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    await call(b, edit(b, clone, 'src/b.ts'));
    const back = await call(b, edit(b, clone, 'src/a.ts'));
    assert.equal(denied(back), true);
    assert.match(
      reason(back),
      new RegExp(
        `^session queue \\(${there}\\): not yet\\. fix-a \\(aaaaaaaa\\) is at work and changed src/a\\.ts`,
      ),
    );
  });

  test('a file that holds the uncommitted work of another session: the note names the clone', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    setStatus(a, 'idle');
    const { queued, recorded } = await change(b, clone, 'src/a.ts');
    assert.equal(denied(queued), false);
    assert.match(
      context(recorded),
      new RegExp(
        `^In ${there}: session-guard: src/a\\.ts \\(changed by session aaaaaaaa\\) already had uncommitted changes`,
      ),
    );
    assert.ok(fs.readdirSync(path.join(stateOf(clone), 'queue', 'ledger')).length > 0);
  });

  test('a shell line that goes there claims its files there, and a script is watched and recorded', async () => {
    const a = await claude(A);
    const b = await claude(B);
    const sed = bash(a, `cd ${clone} && sed -i s/x/y/ src/b.ts`);
    assert.equal(denied(await call(a, sed)), false);
    assert.deepEqual(ticketOf(clone, a).turn.files, ['src/b.ts']);
    assert.deepEqual(ticketsOf(root), []);
    await call(b, edit(b, clone, 'src/a.ts'));
    // What a script changes is read from the tree: nothing on its line names a file.
    const script = bash(a, `cd ${clone} && node tools/rewrite.mjs`, {
      tool_use_id: 'toolu_script1',
    });
    assert.equal(denied(await call(a, script)), false);
    const watch = path.join(stateOf(clone), 'queue', 'watch', 'toolu_script1.json');
    assert.ok(fs.existsSync(watch));
    await call(a, script, { script: guard });
    fs.appendFileSync(path.join(clone, 'src/c.ts'), '// rewritten\n');
    await call(a, after_(script), { script: guard });
    assert.deepEqual(manifestOf(clone, A), ['src/c.ts']);
    assert.equal(fs.existsSync(watch), false);
    assert.deepEqual(manifestOf(root, A), []);
  });

  test('a session that started in the clone itself shares the queue of the clone', async () => {
    const a = await claude(A);
    const c = await claude(C);
    await change(a, clone, 'src/a.ts');
    const waiting = start(c, edit(c, clone, 'src/a.ts'), { ...SLOW, from: clone });
    assert.ok(await until(() => waitsOf(clone, c).length === 1));
    assert.deepEqual(atWork(clone), [a.pid, c.pid]);
    setStatus(a, 'idle');
    const passed = await waiting.done;
    // For that session the clone is "this directory".
    assert.match(context(passed), /^session queue: fix-a \(aaaaaaaa\) works in this directory/m);
    assert.match(context(passed), /^session queue: this call waited .* for fix-a \(aaaaaaaa\)/m);
  });

  test('a place there comes free once the work of a session there is committed and pushed', async () => {
    const [a, b, c] = [await claude(A), await claude(B), await claude(C)];
    const first = git(clone, 'rev-parse', 'origin/work').stdout.trim();
    await change(a, clone, 'src/a.ts');
    await change(b, clone, 'src/b.ts');
    for (const session of [a, b]) {
      await call(session, stop(session));
      setStatus(session, 'idle');
    }
    const next = () => call(c, edit(c, clone, 'src/c.ts'));
    try {
      const held = await next();
      assert.match(
        reason(held),
        new RegExp(`^session queue \\(${there}\\): no place there yet\\.`),
      );
      assert.match(
        reason(held),
        /fix-a \(aaaaaaaa\) is done, but 1 file it changed is not committed/,
      );
      git(clone, 'add', 'src/a.ts');
      git(clone, 'commit', '-q', '-m', 'the work of a');
      // A commit that no remote has does not give the place back.
      assert.match(
        reason(await next()),
        /fix-a \(aaaaaaaa\) is done, but 1 file it changed is in a commit/,
      );
      assert.deepEqual(atWork(clone), [a.pid, b.pid]);
      git(clone, 'push', '-q', 'origin', 'work');
      assert.equal(denied(await next()), false);
      assert.deepEqual(atWork(clone), [b.pid, c.pid]);
      assert.deepEqual(ticketsOf(root), []);
    } finally {
      git(clone, 'push', '-q', '-f', 'origin', `${first}:work`);
    }
  });

  test('a git sweep there that would take in the work of another session asks the user', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(b, clone, 'src/b.ts');
    setStatus(b, 'idle');
    const prompt = { hook_event_name: 'UserPromptSubmit', session_id: A, prompt_id: 'prompt-1' };
    await call(a, { ...prompt, prompt: 'commit and push the fix' }, { script: guard });
    const sweep = await call(a, bash(a, `cd ${clone} && git add -A`), { script: guard });
    assert.equal(told(sweep)?.permissionDecision, 'ask');
    assert.match(reason(sweep), new RegExp(`^In ${there}: `));
    assert.match(
      reason(sweep),
      /would take in files that another active session is working on: src\/b\.ts/,
    );
    // The same line in a turn that asked for git passes where no other session has work.
    setStatus(b, 'busy');
    git(clone, 'checkout', '-q', '--', 'src/b.ts');
    fs.rmSync(path.join(stateOf(clone), 'sessions', B), { recursive: true, force: true });
    assert.equal((await call(a, bash(a, `cd ${clone} && git add -A`), { script: guard })).raw, '');
  });
});

describe('where the other clone is not looked after', () => {
  const off = { env: { CLAUDE_KIT_CONFIG: IGNORE } };

  test('with policy.otherCheckouts "ignore" a call there is left alone, as before', async () => {
    const a = await claude(A);
    const { queued, recorded } = await change(a, clone, 'src/a.ts', off);
    assert.equal(queued.raw, '');
    assert.equal(recorded.raw, '');
    const line = bash(a, `cd ${clone} && sed -i s/x/y/ src/b.ts`);
    assert.equal((await call(a, line, off)).raw, '');
    assert.equal((await call(a, line, { ...off, script: guard })).raw, '');
    assert.equal(fs.existsSync(stateOf(clone)), false);
    assert.deepEqual(ticketsOf(root), []);
  });

  test('a clone of another repository, and a file outside every checkout', async () => {
    const a = await claude(A);
    await change(a, foreign, 'src/a.ts');
    fs.mkdirSync(path.join(base, 'scratch'), { recursive: true });
    await change(a, path.join(base, 'scratch'), 'notes.md');
    const line = bash(a, `cd ${foreign} && sed -i s/x/y/ src/a.ts`);
    assert.equal((await call(a, line)).raw, '');
    assert.equal(fs.existsSync(stateOf(foreign)), false);
    assert.equal(fs.existsSync(stateOf(clone)), false);
  });

  test('a call that stays where the session started is answered as it always was', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, root, 'src/a.ts');
    const beside = await call(b, edit(b, root, 'src/b.ts'));
    assert.match(
      context(beside),
      /^session queue: fix-a \(aaaaaaaa\) works in this directory at the same time\./,
    );
    const same = await call(b, edit(b, root, 'src/b.ts', { prompt_id: 'prompt-2' }), off);
    assert.equal(same.raw, beside.raw);
    assert.deepEqual(atWork(root), [a.pid, b.pid]);
    assert.equal(fs.existsSync(stateOf(clone)), false);
  });
});

describe('a session in the queues of two clones', () => {
  test('the end of its turn is marked in both, and the user hears who waits in the clone', async () => {
    const a = await claude(A);
    const b = await claude(B);
    const c = await claude(C);
    await change(a, root, 'src/c.ts');
    await change(a, clone, 'src/a.ts');
    await call(b, edit(b, clone, 'src/b.ts'));
    assert.equal(denied(await call(c, edit(c, clone, 'src/c.ts'))), true);
    assert.equal(ticketOf(root, a).closed, undefined);
    const ended = await call(a, stop(a));
    assert.ok(ticketOf(root, a).closed > 0);
    assert.ok(ticketOf(clone, a).closed > 0);
    assert.match(
      ended.out.systemMessage,
      new RegExp(`^ckit queue \\(${there}\\): 1 session waits for a place there, and this one`),
    );
    assert.equal(ended.out.decision, undefined);
    // A subagent that stops ends no turn, in neither queue.
    const before = ticketOf(clone, a).closed;
    await call(a, stop(a, { agent_id: 'agent-1' }));
    assert.equal(ticketOf(clone, a).closed, before);
  });

  test('a call held back in the clone sends the stop back once, and the git request outlives it', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    await call(b, edit(b, clone, 'src/b.ts'));
    const asks = { hook_event_name: 'UserPromptSubmit', prompt: 'fix it, then commit and push' };
    await call(b, { ...asks, session_id: B, prompt_id: 'prompt-1' }, { script: guard });
    const asked = () => readRequest(B, { promptId: 'prompt-1' }).requested;
    assert.equal(asked(), true);
    assert.equal(denied(await call(b, edit(b, clone, 'src/a.ts'))), true);
    assert.deepEqual(ticketsOf(root), []);
    await call(b, stop(b), { script: guard });
    assert.equal(asked(), true, 'the stop is sent back, so the turn goes on');
    const sent = (await call(b, stop(b))).out;
    assert.equal(sent.decision, 'block');
    assert.match(
      sent.reason,
      new RegExp(
        `^session queue \\(${there}\\): a call of this turn was held back for the other session there`,
      ),
    );
    const again = stop(b, { stop_hook_active: true });
    assert.equal((await call(b, again)).out, null, 'it made no call in between');
    await call(b, again, { script: guard });
    assert.equal(asked(), false, 'the turn is over');
  });

  test('a later turn that works only where the session started holds no file in the clone', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    const held = () => [ticketOf(clone, a).turn.id, ticketOf(clone, a).turn.files];
    assert.deepEqual(held(), ['prompt-1', ['src/a.ts']]);
    // The turn is over and the next one began: the status says "busy" all the same.
    const next = edit(a, root, 'src/c.ts', { prompt_id: 'prompt-2' });
    assert.equal((await call(a, next)).raw, '');
    assert.deepEqual(held(), ['prompt-2', []]);
    assert.equal(Boolean(ticketOf(clone, a).granted), true);
    const passed = await call(b, edit(b, clone, 'src/a.ts'), SLOW);
    assert.equal(denied(passed), false);
    assert.deepEqual(waitsOf(clone, b), []);
    // One visit in a turn: the next call there finds the ticket as it is.
    const seen = fs.statSync(path.join(stateOf(clone), 'queue', 'tickets', '00000001.json'));
    await call(a, edit(a, root, 'src/c.ts', { prompt_id: 'prompt-2' }));
    const now = fs.statSync(path.join(stateOf(clone), 'queue', 'tickets', '00000001.json'));
    assert.equal(now.mtimeMs, seen.mtimeMs);
  });

  test('a session the user sat down at again waits for no place in the clone any more', async () => {
    const a = await claude(A);
    const b = await claude(B);
    const c = await claude(C);
    await change(a, clone, 'src/a.ts');
    await call(b, edit(b, clone, 'src/b.ts'));
    assert.equal(denied(await call(c, edit(c, clone, 'src/c.ts'))), true);
    assert.equal(Boolean(ticketOf(clone, c).granted), false);
    const attended = edit(c, root, 'src/c.ts', { permission_mode: 'default' });
    assert.equal((await call(c, attended)).raw, '');
    assert.equal(ticketOf(clone, c), undefined);
    assert.deepEqual(atWork(clone), [a.pid, b.pid]);
    // One that works there keeps its place: what it changed is still its to commit.
    await call(a, edit(a, root, 'src/c.ts', { permission_mode: 'default', prompt_id: 'prompt-2' }));
    assert.deepEqual(atWork(clone), [a.pid, b.pid]);
  });

  test('a watch the queue of the clone opened is closed there, whatever the line names by then', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await call(b, edit(b, clone, 'src/a.ts'));
    // The line reaches the clone through a link that the command itself takes away.
    const link = path.join(base, 'link');
    fs.symlinkSync(clone, link);
    const script = bash(a, `cd ${link} && node tools/rewrite.mjs`, { tool_use_id: 'toolu_link1' });
    assert.equal(denied(await call(a, script)), false);
    await call(a, script, { script: guard });
    const watch = path.join(stateOf(clone), 'queue', 'watch', 'toolu_link1.json');
    assert.ok(fs.existsSync(watch));
    fs.appendFileSync(path.join(clone, 'src/c.ts'), '// rewritten\n');
    fs.rmSync(link);
    await call(a, after_(script), { script: guard });
    assert.equal(fs.existsSync(watch), false);
    assert.deepEqual(manifestOf(clone, A), ['src/c.ts']);
  });
});

describe('two sessions that wait for a file of each other through two clones', () => {
  test('the one that came first goes on, the other after that turn', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    await change(b, root, 'src/b.ts');
    const first = start(a, edit(a, root, 'src/b.ts'), SLOW);
    assert.ok(await until(() => waitsOf(root, a).length === 1));
    const second = start(b, edit(b, clone, 'src/a.ts'), SLOW);
    const passed = await first.done;
    assert.equal(denied(passed), false);
    assert.match(
      context(passed),
      /^session queue: fix-b \(bbbbbbbb\) cannot go on before this session does, because sessions here wait for files of each other in a ring, while this call waits for src\/b\.ts of that one, so this call goes first\./m,
    );
    assert.deepEqual(waitsOf(root, a), []);
    await pause(300);
    assert.equal(second.running(), true);
    setStatus(a, 'idle');
    const later = await second.done;
    assert.equal(denied(later), false);
    assert.match(
      context(later),
      new RegExp(
        `session queue \\(${there}\\): this call waited .* for fix-a \\(aaaaaaaa\\), which changed src/a\\.ts`,
      ),
    );
  });
});

describe('the herdr pane of a session that waited in another clone', () => {
  // A stand-in for herdr that writes down how it was called.
  const stub = path.join(base, 'herdr-stub.cjs');
  const log = path.join(base, 'herdr.log');
  const record = `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`;
  fs.writeFileSync(stub, `#!/usr/bin/env node\n${record}\n`, { mode: 0o755 });
  const PANE = { HERDR_ENV: '1', HERDR_PANE_ID: 'p7', HERDR_BIN_PATH: stub };
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];

  test('the label of a wait that was stopped there goes at the next call, wherever that one works', async () => {
    const a = await claude(A);
    const b = await claude(B);
    await change(a, clone, 'src/a.ts');
    await call(b, edit(b, clone, 'src/b.ts'));
    const state = { version: 1, files: {}, decision: { answer: 'applied', at: '' } };
    fs.writeFileSync(path.join(STATE_DIR, 'herdr.json'), JSON.stringify(state));
    fs.rmSync(log, { force: true });
    start(b, edit(b, clone, 'src/a.ts'), { env: { ...SLOW.env, ...PANE } });
    const waits = () => calls().length === 1 && waitsOf(clone, b).length === 1;
    assert.ok(await until(waits));
    assert.equal(typeof ticketOf(clone, b).pane.pid, 'number');
    // The user pressed Esc: the hook ends without a word, and its thread with it.
    const [stopped, ended] = [...hooks].at(-1);
    stopped.kill('SIGKILL');
    await ended;
    assert.equal(calls().length, 1);
    assert.equal((await call(b, edit(b, root, 'src/c.ts'), { env: PANE })).raw, '');
    assert.deepEqual(calls().at(-1).slice(9), ['--clear-state-labels']);
    assert.equal(ticketOf(clone, b).pane, null);
  });
});

describe('ckit on a line of a session whose shell follows the checkout it stands in', () => {
  // What the session start notes for such a Claude process.
  const follow = (session) => {
    const dir = path.join(STATE_DIR, 'shells');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session.pid}.json`), JSON.stringify({ follows: true }));
  };

  test('`ckit verify` behind a cd into the clone takes a place there, and none where it started', async () => {
    const a = await claude(A);
    follow(a);
    await call(a, bash(a, `cd ${clone} && ckit verify`));
    assert.deepEqual([atWork(clone), atWork(root)], [[a.pid], []]);
    // A session whose shell has a pinned root runs the same line where it started.
    const b = await claude(B);
    await call(b, bash(b, `cd ${clone} && ckit verify`));
    assert.deepEqual([atWork(clone), atWork(root)], [[a.pid], [b.pid]]);
    // With the root written on the line it runs in the clone for that session too.
    await call(b, bash(b, `cd ${clone} && CLAUDE_KIT_ROOT=$PWD ckit verify`));
    assert.deepEqual(atWork(clone), [a.pid, b.pid]);
  });

  test('`ckit stage` there is judged by the rules of the clone, not of where it started', async () => {
    const a = await claude(A);
    const b = await claude(B);
    follow(a);
    // The config of the clone alone keeps git read-only for Claude.
    const own = path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'projects', `${projectHash(clone)}.json`);
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, JSON.stringify({ policy: { git: 'readonly' } }));
    try {
      for (const session of [a, b]) {
        const prompt = { hook_event_name: 'UserPromptSubmit', session_id: session.id };
        const asks = { ...prompt, prompt_id: 'prompt-1', prompt: 'commit and push the fix' };
        await call(session, asks, { script: guard });
      }
      const line = `cd ${clone} && ckit stage`;
      const followed = await call(a, bash(a, line), { script: guard });
      assert.equal(denied(followed), true);
      assert.match(reason(followed), new RegExp(`git is read-only for Claude in ${there} `));
      // Where the session started nothing forbids it: the same call passes there.
      assert.equal((await call(a, bash(a, 'ckit stage'), { script: guard })).raw, '');
      // A pinned shell runs the line where the session started, so the clone has no say.
      assert.equal((await call(b, bash(b, line), { script: guard })).raw, '');
      const named = `CLAUDE_KIT_ROOT=${clone} ckit stage`;
      assert.equal(denied(await call(b, bash(b, named), { script: guard })), true);
    } finally {
      fs.rmSync(own, { force: true });
    }
  });
});
