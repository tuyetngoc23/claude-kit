// Run: node --test hooks/memory-guard.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasProc } from '../src/lib/procfs.mjs';
import { descendants, isAlive } from '../src/lib/scope.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-guard-hook-')));
fs.writeFileSync(
  path.join(root, 'package.json'),
  JSON.stringify({ scripts: { start: 'ng serve', build: 'ng build', test: 'ng test' } }),
);
const state = path.join(root, 'state');
const hook = fileURLToPath(new URL('./memory-guard.mjs', import.meta.url));
const env = {
  ...process.env,
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: state,
  CLAUDE_KIT_CONFIG_DIR: path.join(root, 'config'),
  CLAUDE_KIT_NO_SYSTEMD: '1',
  CLAUDE_KIT_MEMORY_GUARD: 'enforce',
};
const session = 'sess-1234-5678-abcd';
after(() => fs.rmSync(root, { recursive: true, force: true }));

function runHook(input, extraEnv = {}) {
  const run = spawnSync(process.execPath, [hook], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...env, ...extraEnv },
    cwd: root,
  });
  const stdout = run.stdout ?? '';
  return {
    status: run.status,
    stdout,
    json: stdout.trim().startsWith('{') ? JSON.parse(stdout) : null,
  };
}

const bash = (event, command, extra = {}) => ({
  hook_event_name: event,
  session_id: session,
  tool_name: 'Bash',
  tool_input: { command },
  tool_use_id: 't-1',
  cwd: root,
  ...extra,
});

describe('memory-guard hook', () => {
  test('refuses an unguarded heavy command and names the guarded one', () => {
    const { json } = runHook(bash('PreToolUse', 'ng build --output-path /tmp/x'));
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(
      json.hookSpecificOutput.permissionDecisionReason,
      /ckit guard run --label build --session sess-1234-5678-abcd --shell 'ng build --output-path \/tmp\/x'/,
    );
  });

  test('without systemd and without enforce it only observes', () => {
    const auto = runHook(bash('PreToolUse', 'ng build --output-path /tmp/x'), {
      CLAUDE_KIT_MEMORY_GUARD: '',
    });
    assert.equal(auto.stdout, '');
    const off = runHook(
      { hook_event_name: 'SessionStart', session_id: session },
      {
        CLAUDE_KIT_MEMORY_GUARD: 'off',
      },
    );
    assert.equal(off.stdout, '');
  });

  test('an install is heavy too, so it must run under the cap', () => {
    const { json } = runHook(bash('PreToolUse', 'npm i -g memory-guard-fake-pkg'));
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /--label install/);
  });

  test('lets light and guarded commands through', () => {
    assert.equal(runHook(bash('PreToolUse', 'ls -la')).stdout, '');
    assert.equal(runHook(bash('PreToolUse', 'ckit verify x --tests')).stdout, '');
    assert.equal(
      runHook(bash('PreToolUse', "ckit guard run --label build --shell 'ng build'")).stdout,
      '',
    );
    assert.equal(
      runHook(bash('PreToolUse', 'node /opt/ckit/bin/ckit guard run -- ng build')).stdout,
      '',
    );
    assert.equal(runHook(bash('PreToolUse', 'ckit guard status')).stdout, '');
  });

  const reason = (command) =>
    runHook(bash('PreToolUse', command)).json?.hookSpecificOutput.permissionDecisionReason ?? null;

  test('sends a dev server to the one every session shares', () => {
    assert.match(
      reason('cd app && PORT=3100 npx next dev --webpack -p 3100 > /tmp/dev.log 2>&1 &'),
      /a directory has one dev server.*\nckit serve ensure --shell 'cd app && PORT=3100 npx next dev --webpack -p 3100'\n/s,
    );
    assert.match(reason('pnpm start'), /\nckit serve ensure --shell 'pnpm start'\n/);
    assert.match(
      reason(`ckit guard run --label serve --session ${session} -- npx next dev -p 3100`),
      /\nckit serve ensure --shell 'npx next dev -p 3100'\n/,
    );
    assert.match(
      reason("ckit guard run --label serve --shell 'cd app && vite --port 5174'"),
      /\nckit serve ensure --shell 'cd app && vite --port 5174'\n/,
    );
    assert.match(
      reason('npx next dev -p 3100 & sleep 5; npx playwright test'),
      /start the server on its own with `ckit serve ensure --shell '<its command>'`/,
    );
  });

  test('lets the shared server command through, and still guards what follows it', () => {
    assert.equal(reason('ckit serve ensure -- npx next dev -p 3100'), null);
    assert.equal(reason("ckit serve ensure --shell 'cd app && pnpm start'"), null);
    assert.equal(reason('ckit serve status && ckit serve stop'), null);
    assert.match(
      reason('ckit serve ensure -- npx next dev -p 3100 && npx playwright test'),
      /ckit guard run --label tests /,
    );
  });

  test('a watcher is not a server and keeps running under the guard', () => {
    assert.match(reason('webpack --watch'), /ckit guard run --label serve /);
    assert.equal(reason('ckit guard run --label serve -- webpack --watch'), null);
  });

  test('refuses a kill that reaches the servers or browsers of other sessions', () => {
    const cleanup =
      'ps -eo pid,args | grep -E "next dev --webpack -p 3100|chrome --headless=new" | grep -v grep | awk \'{print $1}\' | xargs -r kill -TERM';
    assert.match(reason(cleanup), /would kill a dev server.*use `ckit serve stop`/);
    assert.match(reason('pkill -f vite'), /would kill a dev server/);
    assert.match(
      reason('pkill -f "chrome --headless"'),
      /ends the headless browser of every session.*`ckit guard release --label chrome`/,
    );
    assert.match(
      reason('killall node'),
      /by the name "node" ends the dev servers and the jobs of every session.*ckit guard release --session sess-1234-5678-abcd/,
    );
  });

  test('leaves alone a kill of something else, and text that only mentions one', () => {
    assert.equal(reason('pkill -f vitest'), null);
    assert.equal(reason('kill %1'), null);
    assert.equal(reason('kill 99999999'), null);
    assert.equal(reason('echo "pkill -f next dev"'), null);
    assert.equal(reason("cat > notes.txt <<'EOF'\npkill -f vite\nkill 1234\nEOF"), null);
  });

  test("guards a skill's inline command like a Bash call", () => {
    const inline = (command) => runHook(bash('PreSkillShellCommand', command));
    const refused = inline('ng build --output-path /tmp/x').json.hookSpecificOutput;
    assert.equal(refused.hookEventName, 'PreSkillShellCommand');
    assert.equal(refused.permissionDecision, 'deny');
    assert.match(refused.permissionDecisionReason, /ckit guard run --label build /);
    assert.match(
      inline('pnpm start').json.hookSpecificOutput.permissionDecisionReason,
      /\nckit serve ensure --shell 'pnpm start'\n/,
    );
    assert.match(
      inline('killall node').json.hookSpecificOutput.permissionDecisionReason,
      /ends the dev servers and the jobs of every session/,
    );
    assert.equal(inline('ls -la').stdout, '');
    assert.equal(inline('ckit guard status').stdout, '');
    const direct = runHook(bash('PreToolUse', 'ng build')).json.hookSpecificOutput;
    assert.equal(direct.hookEventName, 'PreToolUse');
  });

  test("the plugin runs it before Bash calls and skills' inline commands, never as a blocker", () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
    for (const event of ['PreToolUse', 'PreSkillShellCommand']) {
      const wired = hooks[event].flatMap(({ matcher, hooks: list }) =>
        list
          .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/memory-guard.mjs')))
          .map(({ onFailure = 'continue' }) => [matcher, onFailure]),
      );
      // Its own failure must never stop a command, so it is wired without onFailure.
      assert.deepEqual(wired, [['Bash', 'continue']], event);
    }
  });

  test('the plugin runs it where a job can be left behind: at each end of a turn and of a session', () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
    for (const event of ['Stop', 'Interrupt', 'SessionEnd']) {
      const wired = hooks[event]
        .flatMap(({ hooks: list }) => list)
        .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/memory-guard.mjs')));
      assert.equal(wired.length, 1, event);
      // A job that does not answer the first signal is given three seconds before the second.
      assert.ok(wired[0].timeout >= 10, event);
    }
  });

  test('refuses a kill aimed at the port or the runner of a shared server', () => {
    const dir = path.join(state, 'serve');
    fs.mkdirSync(dir, { recursive: true });
    const record = { id: 'shared1', top: root, pkg: root, program: 'next dev', name: 'next dev' };
    fs.writeFileSync(
      path.join(dir, 'shared1.json'),
      JSON.stringify({ ...record, port: 43117, runner: process.pid }),
    );
    try {
      assert.match(reason('lsof -ti:43117 | xargs kill'), /would kill a dev server/);
      assert.match(reason('fuser -k 43117/tcp'), /would kill a dev server/);
      assert.match(reason(`kill ${process.pid}`), /would kill a dev server/);
      const started = { hook_event_name: 'SessionStart', session_id: session, cwd: root };
      assert.match(
        runHook(started).stdout,
        /dev server of this directory, shared: http:\/\/localhost:43117 \(next dev\); `ckit serve ensure` reuses it/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A guarded job that stays up, as a headless browser does, started the way the Bash tool would.
  function guardedJob(sessionId) {
    const ckit = fileURLToPath(new URL('../bin/ckit', import.meta.url));
    const config = path.join(root, 'low-floor.json');
    fs.writeFileSync(config, JSON.stringify({ memoryGuard: { floorMB: 0 } }));
    const forever = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
    const runner = spawn(
      process.execPath,
      [ckit, 'guard', 'run', '--label', 'chrome', '--reserve', '1', '--', ...forever],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'inherit'],
        env: {
          ...env,
          CLAUDE_KIT_CONFIG: config,
          CLAUDE_SESSION_ID: '',
          CLAUDE_CODE_SESSION_ID: sessionId,
        },
      },
    );
    return {
      runner,
      started: new Promise((resolve) =>
        runner.stdout.on('data', (chunk) => /chrome started/.test(chunk) && resolve()),
      ),
      exited: new Promise((resolve) => runner.on('exit', resolve)),
    };
  }
  const other = 'other-9999-8888-7777';

  test('without systemd the end of a session still stops its jobs, and only its own', async () => {
    const [mine, theirs] = [guardedJob(session), guardedJob(other)];
    await Promise.all([mine.started, theirs.started]);
    const [job] = descendants(mine.runner.pid);
    const begun = runHook({ hook_event_name: 'SessionStart', session_id: session, cwd: root });
    assert.match(begun.stdout, / 2 guard job\(s\) running/);
    const turn = runHook({ hook_event_name: 'Stop', session_id: session });
    assert.deepEqual([turn.status, turn.stdout, isAlive(mine.runner.pid)], [0, '', true]);
    assert.equal(runHook({ hook_event_name: 'SessionEnd', session_id: session }).status, 0);
    assert.equal(await mine.exited, 143);
    assert.deepEqual([isAlive(job), isAlive(theirs.runner.pid)], [false, true]);
    theirs.runner.kill('SIGTERM');
    assert.equal(await theirs.exited, 143);
  });

  // The hook as a process of its own, for what happens while it runs.
  function startHook(input, extraEnv = {}) {
    const run = spawn(process.execPath, [hook], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...env, ...extraEnv },
    });
    let stdout = '';
    run.stdout.on('data', (chunk) => (stdout += chunk));
    run.stdin.end(JSON.stringify(input));
    return new Promise((resolve) => run.on('exit', (status) => resolve([status, stdout])));
  }

  test('an interrupt stops what a killed runner left, in silence, and looks again for a runner killed later', async () => {
    const jobs = [guardedJob(session), guardedJob(session), guardedJob(session)];
    const [gone, late, kept] = jobs;
    await Promise.all(jobs.map((job) => job.started));
    const [first, second] = [gone, late].map((job) => descendants(job.runner.pid)[0]);
    let turn = null;
    try {
      // A runner that is killed outright cannot stop its job, and no Stop hook follows an interrupt.
      gone.runner.kill('SIGKILL');
      await gone.exited;
      assert.equal(isAlive(first), true);
      const interrupt = { hook_event_name: 'Interrupt', source: 'user', reason: 'stop' };
      const input = { ...interrupt, session_id: session, cwd: root };
      turn = startHook(input, { CLAUDE_KIT_GUARD_KILLED_AFTER_MS: '1500' });
      // The first look is over once that job is gone. Claude Code kills the command it stopped
      // after it: a runner that was still ending its job then.
      for (const end = Date.now() + 15_000; isAlive(first) && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(isAlive(first), false);
      late.runner.kill('SIGKILL');
      await late.exited;
      assert.deepEqual(await turn, [0, '']);
      assert.deepEqual([isAlive(second), isAlive(kept.runner.pid)], [false, true]);
    } finally {
      // The hook removes the note of a job it stops: it has to be over before the folder goes.
      for (const job of [late, kept]) job.runner.kill('SIGTERM');
      await Promise.all([late.exited, kept.exited, turn]);
      for (const job of [first, second]) if (isAlive(job)) process.kill(job, 'SIGKILL');
    }
  });

  test('an interrupt with no job of the session at work is over at once', async () => {
    const theirs = guardedJob(other);
    await theirs.started;
    try {
      const interrupt = { hook_event_name: 'Interrupt', source: 'user', reason: 'stop' };
      const began = Date.now();
      // A minute to look again would show: the job of another session is no reason to stay.
      const turn = runHook(
        { ...interrupt, session_id: session, cwd: root },
        { CLAUDE_KIT_GUARD_KILLED_AFTER_MS: '60000' },
      );
      assert.deepEqual([turn.status, turn.stdout], [0, '']);
      assert.ok(Date.now() - began < 30_000);
      assert.equal(isAlive(theirs.runner.pid), true);
    } finally {
      theirs.runner.kill('SIGTERM');
      await theirs.exited;
    }
  });

  const environment = hasProc() ? 'here the environment of the runner names its session' : false;
  const byNote = 'without /proc the note of a runner tells whose job a process is';
  test(byNote, { skip: environment }, async () => {
    const [mine, theirs] = [guardedJob(session), guardedJob(other)];
    await Promise.all([mine.started, theirs.started]);
    const jobOf = (job) => descendants(job.runner.pid)[0];
    try {
      assert.equal(reason(`kill ${jobOf(mine)}`), null);
      assert.match(
        reason(`kill -9 ${jobOf(theirs)}`),
        /belongs to a job of another session \(other-99\)/,
      );
    } finally {
      for (const job of [mine, theirs]) job.runner.kill('SIGTERM');
      await Promise.all([mine.exited, theirs.exited]);
    }
  });

  test('a stop only tidies scopes and leaves temporary installs to the install guard', () => {
    const stopped = runHook({ hook_event_name: 'Stop', session_id: session });
    assert.deepEqual([stopped.status, stopped.stdout], [0, '']);
  });

  test('after a command it says that memory is short, unless the system itself calls it normal', () => {
    const [meminfo, pressure] = ['meminfo', 'pressure'].map((name) => path.join(root, name));
    fs.writeFileSync(meminfo, 'MemTotal: 7340032 kB\nMemAvailable: 1536000 kB\n');
    const note = (level) => {
      if (level) fs.writeFileSync(pressure, `level ${level}\n`);
      const machine = { CLAUDE_KIT_MEMINFO: meminfo, CLAUDE_KIT_PRESSURE: level ? pressure : '' };
      const { json } = runHook(bash('PostToolUse', 'ls'), machine);
      return json?.hookSpecificOutput.additionalContext ?? null;
    };
    assert.equal(
      note(null),
      'memory-guard: only 1.5G available; run `ckit guard release` or wait before the next heavy job',
    );
    assert.equal(note('normal'), null);
    assert.equal(
      note('warning'),
      'memory-guard: only 1.5G available and the system reports memory pressure (warning); run `ckit guard release` or wait before the next heavy job',
    );
  });

  test('prints a status line at session start', () => {
    const { stdout } = runHook({ hook_event_name: 'SessionStart', session_id: session });
    assert.match(stdout, /^memory-guard: available \S+ of \S+ · swap (used|sized)/);
  });

  test('ignores malformed input', () => {
    const run = runHook('not json');
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
  });
});
