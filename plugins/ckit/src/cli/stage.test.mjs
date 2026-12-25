// Run: node --test src/cli/stage.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-stage-cli-')));
const root = path.join(base, 'repo');
const file = (rel) => path.join(root, rel);
const put = (rel, content) => {
  fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
  fs.writeFileSync(file(rel), content);
};
function git(...args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
const UTIL = [
  'export const one = 1;',
  '// two',
  '// 3',
  '// 4',
  '// 5',
  '// 6',
  '// three',
  '// 8',
  'export const last = 9;',
];
put('package.json', '{ "name": "fixture", "type": "module" }\n');
put(
  'tsconfig.json',
  JSON.stringify({
    compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' },
  }),
);
put('src/util.ts', `${UTIL.join('\n')}\n`);
put('.gitignore', 'node_modules\n');
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('add', '.');
git('commit', '-q', '-m', 'init');
const first = git('rev-parse', 'HEAD').trim();

// ckit reads its root and its state directory once, when its modules load.
const vars = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '',
};
Object.assign(process.env, vars);
// The check of the staged files runs in this process: a test starts no memory-capped scope.
fs.mkdirSync(vars.CLAUDE_KIT_CONFIG_DIR, { recursive: true });
fs.writeFileSync(
  path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'),
  JSON.stringify({ memoryGuard: { enabled: false } }),
);
const { QUEUE_DIR, SESSIONS_DIR } = await import('../lib/root.mjs');
const { compilerFor } = await import('../lib/typescript.mjs');
const typed = Boolean(compilerFor(root).found);

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const hook = fileURLToPath(new URL('../../hooks/session-guard.mjs', import.meta.url));
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [SESSIONS_DIR, QUEUE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
  git('reset', '-q', '--hard', first);
  git('clean', '-fdq');
});

const stageIn = (env, ...args) => {
  const run = spawnSync(process.execPath, [bin, 'stage', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const ckit = (session, ...args) =>
  stageIn({ ...process.env, CLAUDE_SESSION_ID: session ?? '' }, ...args);
// A machine with the guard on and too little memory for the compiler, described to the guard
// by a file. What a scope around this test file sets is left out, or no guard would start.
const small = path.join(base, 'small');
fs.mkdirSync(small);
fs.writeFileSync(path.join(small, 'meminfo'), 'MemTotal: 8388608 kB\nMemAvailable: 512000 kB\n');
fs.writeFileSync(
  path.join(small, 'config.json'),
  JSON.stringify({ memoryGuard: { enabled: 'auto', hopelessWaitSeconds: 1 } }),
);
const onSmallMachine = (session, ...args) => {
  const env = {
    ...process.env,
    CLAUDE_SESSION_ID: session,
    CLAUDE_KIT_CONFIG: path.join(small, 'config.json'),
    CLAUDE_KIT_MEMINFO: path.join(small, 'meminfo'),
    CLAUDE_KIT_NO_SYSTEMD: '1',
  };
  for (const name of ['GUARD_UNIT', 'GUARD_LABEL', 'MEMORY_GUARD', 'PRESSURE'])
    delete env[`CLAUDE_KIT_${name}`];
  return stageIn(env, ...args);
};
// One Edit or Write of a session, with the session guard before and after it as Claude Code
// runs it.
function write(session, rel, content) {
  const send = (event) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        hook_event_name: event,
        session_id: session,
        cwd: root,
        tool_name: 'Write',
        tool_input: { file_path: file(rel) },
      }),
      env: { ...process.env },
      encoding: 'utf8',
    });
  assert.equal(send('PreToolUse').status, 0);
  put(rel, content);
  assert.equal(send('PostToolUse').status, 0);
}
const util = (edits) => {
  const all = fs.readFileSync(file('src/util.ts'), 'utf8').split('\n');
  for (const [number, text] of Object.entries(edits)) all[number - 1] = text;
  return all.join('\n');
};
const TWO = { 2: 'export const two = 2;' };
const THREE = { 7: 'export const three = 3;' };
// Both sessions add an export to one file, and each a file of its own that uses its export.
function bothAtWork({ main = 'two' } = {}) {
  write(A, 'src/util.ts', util(TWO));
  write(B, 'src/util.ts', util(THREE));
  write(
    A,
    'src/main.ts',
    `import { ${main} } from './util';\nexport const main: number = ${main};\n`,
  );
  write(
    B,
    'src/other.ts',
    "import { three } from './util';\nexport const other: number = three;\n",
  );
}
const shown = () => git('show', '--stat', '--format=').trim().split('\n').slice(0, -1);

describe('ckit stage', () => {
  test('each session stages and commits its own work, a shared file by parts', () => {
    bothAtWork();
    const mine = ckit(A);
    assert.equal(mine.code, 0, mine.out + mine.err);
    assert.match(
      mine.out,
      /^ckit stage: staged 2 file\(s\) of session aaaaaaaa\n {2}whole file: src\/main\.ts\n/,
    );
    assert.match(
      mine.out,
      /\n {2}this session's part only: src\/util\.ts \(the part of session bbbbbbbb stays unstaged\)\n/,
    );
    assert.match(mine.out, /\n src\/main\.ts \| 2 \+\+\n src\/util\.ts \| 2 \+-\n 2 files changed/);
    if (typed) assert.match(mine.out, /\n\[ok\] staged types: TypeScript [^\n]*; 2 root file\(s\)/);
    assert.match(
      mine.out,
      /\nnext: git commit -m "…" {3}\(no file names and no -a: [^\n]*\nundo: git restore --staged -- <files>\n$/,
    );
    // The working tree is as both sessions left it.
    assert.equal(fs.readFileSync(file('src/util.ts'), 'utf8'), util({ ...TWO, ...THREE }));
    git('commit', '-q', '-m', 'the work of a');
    assert.deepEqual(
      shown().map((line) => line.trim().split(' ')[0]),
      ['src/main.ts', 'src/util.ts'],
    );
    assert.doesNotMatch(git('show', 'HEAD:src/util.ts'), /const three/);
    assert.equal(
      ckit(A).out,
      'ckit stage: nothing to stage: session aaaaaaaa has no uncommitted change of its own.\n',
    );

    const theirs = ckit(B);
    assert.equal(theirs.code, 0, theirs.out + theirs.err);
    assert.match(
      theirs.out,
      /^ckit stage: staged 2 file\(s\) of session bbbbbbbb\n {2}whole file: src\/other\.ts, src\/util\.ts\n/,
    );
    assert.match(
      theirs.out,
      /\n\[skip\] staged: the index holds these files as the working tree has them/,
    );
    git('commit', '-q', '-m', 'the work of b');
    assert.equal(git('status', '--porcelain'), '');
  });

  test(
    'a staged file that needs what stays behind fails the check',
    { skip: !typed && 'no TypeScript on this machine' },
    () => {
      bothAtWork({ main: 'three' });
      const mine = ckit(A);
      assert.equal(mine.code, 1, mine.out + mine.err);
      assert.match(
        mine.out,
        /\n\[FAIL\] staged types: [^\n]*\n {2}src\/main\.ts:1:\d+ TS2305 [^\n]*'three'/,
      );
      assert.match(
        mine.out,
        /\nThe commit would not stand without changes that stay behind\. Do not commit yet/,
      );
      assert.doesNotMatch(mine.out, /next: git commit/);
      // The check alone says the same, and the working tree would have passed.
      const again = ckit(A, '--check');
      assert.equal(again.code, 1);
      assert.match(again.out, /^\[FAIL\] staged types/);
      assert.equal(ckit(A, '--no-check').code, 0);
    },
  );

  test('an import of a file that is not in the index fails the check, also without a compiler', () => {
    write(A, 'src/app.mjs', "import { help } from './helper.mjs';\nexport const app = help;\n");
    write(B, 'src/helper.mjs', 'export const help = 1;\n');
    const mine = ckit(A);
    assert.equal(mine.code, 1, mine.out + mine.err);
    assert.match(
      mine.out,
      /\n\[FAIL\] staged imports: 1 import\(s\) of files that the commit would not hold\n {2}src\/app\.mjs imports \.\/helper\.mjs: src\/helper\.mjs is not in the index \(not staged\)\n/,
    );
    git('add', 'src/helper.mjs');
    const whole = ckit(A, '--check');
    assert.deepEqual(
      [whole.code, whole.out],
      [
        0,
        '[skip] staged: the index holds these files as the working tree has them; `ckit verify` covers that\n',
      ],
    );
  });

  test('where the memory guard has no room for the compiler, the types get a warning and the rest is checked', () => {
    bothAtWork();
    const mine = onSmallMachine(A);
    assert.equal(mine.code, 0, mine.out + mine.err);
    assert.match(
      mine.err,
      /^memory-guard: gave up after \d+s: needs 1\.5G, free for jobs -1\.5G, and no running job/m,
    );
    assert.match(
      mine.out,
      /\n\[warn\] staged types: not checked: the memory guard had no room for the compiler, as its lines above say; `ckit stage --check` checks again once `ckit guard status` shows room\n/,
    );
    assert.match(mine.out, /\n\[ok\] staged imports: 2 file\(s\)\n/);
    assert.match(mine.out, /\nnext: git commit -m "…" /);
    assert.doesNotMatch(mine.out, /The commit would not stand|\[FAIL\]/);
    assert.equal(onSmallMachine(A, '--check').code, 0);
  });

  test('without the compiler an import of a file that stays behind still fails the check', () => {
    write(A, 'src/app.ts', "import { help } from './helper';\nexport const app: number = help;\n");
    write(B, 'src/helper.ts', 'export const help = 1;\n');
    const mine = onSmallMachine(A);
    assert.equal(mine.code, 1, mine.out + mine.err);
    assert.match(mine.out, /\n\[warn\] staged types: not checked: the memory guard had no room /);
    assert.match(
      mine.out,
      /\n\[FAIL\] staged imports: 1 import\(s\) of files that the commit would not hold\n {2}src\/app\.ts imports \.\/helper: src\/helper\.ts is not in the index \(not staged\)\n/,
    );
    assert.match(mine.out, /\nThe commit would not stand without changes that stay behind\./);
    const again = onSmallMachine(A, '--check');
    assert.equal(again.code, 1);
    assert.match(again.out, /^\[FAIL\] staged imports: /m);
  });

  test('a file whose parts cannot be told apart is left out, with a way on', () => {
    write(A, 'src/util.ts', util(TWO));
    write(B, 'src/util.ts', util({ 3: 'export const three = 3;' }));
    const second = ckit(B);
    assert.equal(second.code, 1);
    assert.equal(
      second.out,
      [
        'ckit stage: staged 0 file(s) of session bbbbbbbb',
        '  left out: src/util.ts: its changes touch lines that session aaaaaaaa changed too, so the two parts cannot be told apart',
        '  A file left out can be committed after the other session has committed its part (run `ckit stage` again then), or the user commits the changes of both sessions together.',
        '',
      ].join('\n'),
    );
    assert.equal(git('diff', '--cached', '--name-only'), '');
  });

  test('--dry-run shows the plan and leaves the index alone', () => {
    bothAtWork();
    const plan = ckit(A, '--dry-run');
    assert.equal(plan.code, 0);
    assert.match(plan.out, /^ckit stage: would stage 2 file\(s\) of session aaaaaaaa\n/);
    assert.doesNotMatch(plan.out, /next:|\[ok\]|\[FAIL\]/);
    assert.equal(git('diff', '--cached', '--name-only'), '');
  });

  test('changed files that no session recorded are named and stay unstaged', () => {
    write(A, 'src/main.ts', 'export const main = 1;\n');
    // What a script or the user changes passes no hook, so no session has it on record.
    put('src/made.ts', 'export const made = 1;\n');
    put('src/util.ts', util(TWO));
    const hint =
      '  not recorded for any session: 2 changed file(s), as after a script or a change by hand: src/made.ts, src/util.ts. `git add <files>` stages those that belong to this work.';
    const mine = ckit(A, '--no-check');
    assert.equal(mine.code, 0, mine.out + mine.err);
    assert.equal(
      mine.out.split('\n').slice(0, 3).join('\n'),
      `ckit stage: staged 1 file(s) of session aaaaaaaa\n  whole file: src/main.ts\n${hint}`,
    );
    assert.equal(git('diff', '--cached', '--name-only'), 'src/main.ts\n');
    git('commit', '-q', '-m', 'the work of a');
    const none =
      'ckit stage: nothing to stage: session aaaaaaaa has no uncommitted change of its own.';
    assert.equal(ckit(A).out, `${none}\n${hint}\n`);
    // A file of another session is that session's to stage: it is not named here.
    write(B, 'src/made.ts', 'export const made = 2;\n');
    assert.match(
      ckit(A).out,
      /: 1 changed file\(s\), as after a script or a change by hand: src\/util\.ts\./,
    );
  });

  test('the words it does not take, and a call without a session', () => {
    assert.match(ckit(A, '--help').out, /^usage: ckit stage \[<file>…\]/);
    const unknown = ckit(A, '--all');
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /^ckit stage: unknown option --all\nusage: /);
    const nobody = ckit(null);
    assert.equal(nobody.code, 2);
    assert.match(nobody.err, /^ckit stage: no session id .*pass --session <id>\n$/);
    write(B, 'src/other.ts', 'export const other = 1;\n');
    const named = ckit(null, '--session', B);
    assert.match(named.out, /^ckit stage: staged 1 file\(s\) of session bbbbbbbb\n/);
    const held = ckit(A);
    assert.equal(held.code, 1);
    assert.match(held.err, /^ckit stage: session bbbbbbbb staged 1 file\(s\) with `ckit stage`/);
    assert.equal(ckit(A, '--check').code, 0);
  });
});

describe('ckit stage in the shell of a session that follows the checkout it stands in', () => {
  const other = path.join(base, 'other');
  const far = path.join(other, 'src', 'far.ts');
  const gitAt = (...args) => spawnSync('git', ['-C', other, ...args], { encoding: 'utf8' }).stdout;
  fs.mkdirSync(path.dirname(far), { recursive: true });
  fs.writeFileSync(far, 'export const far = 1;\n');
  gitAt('init', '-q', '-b', 'work');
  gitAt('config', 'user.email', 'fixture@example.com');
  gitAt('config', 'user.name', 'fixture');
  gitAt('add', '.');
  gitAt('commit', '-q', '-m', 'init');
  // The shell of such a session: no root is pinned, and it knows where the session started.
  const shell = (cwd, ...args) => {
    const env = { ...process.env, CLAUDE_SESSION_ID: A, CLAUDE_KIT_SESSION_ROOT: root };
    for (const name of ['CLAUDE_KIT_ROOT', 'CLAUDE_PROJECT_DIR']) delete env[name];
    return spawnSync(process.execPath, [bin, 'stage', '--no-check', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
  };
  const staged = (list) => list.trim().split('\n').filter(Boolean);

  test('the work of the session in the checkout the shell stands in, without a root on the line', () => {
    // The session guard records the change for the other checkout, as it does for a clone.
    const send = (event) =>
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify({
          hook_event_name: event,
          session_id: A,
          cwd: other,
          tool_name: 'Write',
          tool_input: { file_path: far },
        }),
        env: { ...process.env, CLAUDE_KIT_ROOT: other },
        encoding: 'utf8',
      });
    assert.equal(send('PreToolUse').status, 0);
    fs.writeFileSync(far, 'export const far = 2;\n');
    assert.equal(send('PostToolUse').status, 0);
    write(A, 'src/main.ts', 'export const main = 1;\n');

    const there = shell(path.join(other, 'src'));
    assert.equal(there.status, 0, there.stderr);
    assert.match(there.stdout, /staged 1 file/);
    assert.deepEqual(staged(gitAt('diff', '--cached', '--name-only')), ['src/far.ts']);
    assert.deepEqual(staged(git('diff', '--cached', '--name-only')), []);
    // From outside every checkout, and from below where the session started: its own root.
    assert.equal(shell(base, '--dry-run').status, 0);
    assert.deepEqual(staged(git('diff', '--cached', '--name-only')), []);
    const here = shell(path.join(root, 'src'));
    assert.equal(here.status, 0, here.stderr);
    assert.deepEqual(staged(git('diff', '--cached', '--name-only')), ['src/main.ts']);
  });
});
