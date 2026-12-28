// Run: node --test src/lib/session-queue-class.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-class-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(path.join(root, 'trees', 'fix'), { recursive: true });
// A worktree below the root is a checkout of its own.
fs.writeFileSync(path.join(root, 'trees', 'fix', '.git'), 'gitdir: elsewhere\n');
const other = path.join(base, 'other');
fs.mkdirSync(path.join(other, 'src'), { recursive: true });

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const { classify } = await import('./session-queue-class.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const bash = (command) => classify('Bash', { command }, { cwd: root });
const kinds = (lines) => lines.map((line) => [line, bash(line).kind]);
const all = (lines, kind) => lines.map((line) => [line, kind]);

describe('classify: shell lines', () => {
  test('a line that only looks, stages or commits waits for nobody', () => {
    const lines = [
      'git status --short',
      'grep -rn foo src | head -3',
      'git add src/a.ts && git commit -m x -- src/a.ts && git push',
      'git commit -am x',
      'git fetch origin',
      'git stash list',
      'git restore --staged -- src/a.ts',
      'git restore -S src/a.ts',
      'git apply --cached fix.patch',
      'git reset -q -- src/a.ts',
      'git reset HEAD src/a.ts',
      'git reset',
      'git rm --cached src/a.ts',
      'ckit queue release',
      'ckit --help',
      'ckit verify --help | head -40',
      'ckit guard status',
      'ckit stage src/a.ts',
      'ckit draft take src/a.ts',
      'ckit draft status',
    ];
    assert.deepEqual(kinds(lines), all(lines, 'look'));
    assert.deepEqual(bash('git status'), { kind: 'look', claims: [], watch: false });
  });

  test('a line whose targets can be read claims them, and is watched for more', () => {
    assert.deepEqual(bash('echo hi > src/out.txt'), {
      kind: 'files',
      claims: ['src/out.txt'],
      watch: true,
    });
    assert.deepEqual(bash('sed -i s/a/b/ src/a.ts && rm -rf src/old').claims, [
      'src/a.ts',
      'src/old',
    ]);
    // A file of another checkout below the root is not this queue's.
    assert.deepEqual(bash('echo hi > trees/fix/out.txt'), {
      kind: 'other',
      claims: [],
      watch: true,
    });
  });

  test('a command that changes the branch, the whole tree or the packages needs the directory to itself', () => {
    const lines = [
      'git switch -c feat/x',
      'git checkout main',
      'git pull',
      'git merge origin/main',
      'git rebase main',
      'git reset --hard',
      'git reset --soft HEAD~1',
      'git reset main',
      'git apply fix.patch',
      'git apply --cached --index fix.patch',
      'git rm src/a.ts',
      'git stash',
      'git restore src/a.ts',
      'git restore --staged --worktree src/a.ts',
      'git tag v1',
      'cd src && git checkout -- .',
      'npm install',
      'npm ci',
      'npm install --no-save left-pad',
      'echo done > src/out.txt && git pull',
    ];
    assert.deepEqual(kinds(lines), all(lines, 'wide'));
    assert.deepEqual(bash('git pull'), { kind: 'wide', claims: [], watch: false });
  });

  test('a path through a link that leads here is no other clone', () => {
    const link = path.join(base, 'link');
    fs.symlinkSync(root, link);
    assert.equal(bash(`git -C ${link} switch -c feat/x`).kind, 'wide');
    assert.deepEqual(bash(`echo x > ${link}/src/a.ts`).claims, ['src/a.ts']);
  });

  test('a line that works in another clone or worktree throughout only looks from here', () => {
    const lines = [
      `git -C ${other} switch -c feat/x`,
      'git -C ../other pull',
      'cd trees/fix && git rebase main',
      `cd ${other} && npm test`,
      `cd ${other} && git checkout main && npm install`,
      `V=${other}; cd "$V"; git add -A; git reset --hard; echo done > src/out.txt`,
    ];
    assert.deepEqual(kinds(lines), all(lines, 'look'));
    assert.deepEqual(bash(`cd ${other} && npm test`), { kind: 'look', claims: [], watch: false });
    // What it writes or runs here is sorted as before.
    assert.deepEqual(bash(`cd ${other} && cp src/a.ts ${root}/src/a.ts`).claims, ['src/a.ts']);
    assert.equal(bash(`cd ${other} && npm test; cd ${root} && npm test`).kind, 'other');
    assert.equal(bash(`cd ${other} && git -C ${root} pull`).kind, 'wide');
    assert.equal(bash(`cd ${other} && ckit verify`).kind, 'other');
    // A directory ckit cannot read counts as this one.
    assert.equal(bash('git -C "$DIR" pull').kind, 'wide');
    assert.equal(bash('cd "$DIR" && git pull').kind, 'wide');
    assert.equal(bash('git -C src pull').kind, 'wide');
  });

  test('any other line runs at once and is watched', () => {
    const lines = [
      'npm test',
      'python3 tools/gen.py',
      'npx prettier --write src/a.ts',
      'node scripts/build.mjs',
      'ckit draft put',
      'pip install requests',
    ];
    assert.deepEqual(kinds(lines), all(lines, 'other'));
    assert.deepEqual(bash('npm test'), { kind: 'other', claims: [], watch: true });
  });
});

describe('classify: ckit draft put', () => {
  test('claims every file the session holds as a draft', async () => {
    const { take } = await import('./draft.mjs');
    const id = 'dddddddd-0000-4000-8000-000000000004';
    take(id, ['src/draft.ts', 'src/more.ts'], { to: path.join(base, 'pad'), cwd: root });
    const line = (command, sessionId = id) =>
      classify('Bash', { command }, { cwd: root, sessionId });
    const claimed = { kind: 'files', claims: ['src/draft.ts', 'src/more.ts'], watch: true };
    assert.deepEqual(line('ckit draft put'), claimed);
    assert.deepEqual(line('cd src && node /opt/kit/bin/ckit draft put draft.ts'), claimed);
    assert.deepEqual(line('ckit draft put && echo done > src/out.txt').claims, [
      'src/out.txt',
      'src/draft.ts',
      'src/more.ts',
    ]);
    assert.equal(line('ckit draft put && git pull').kind, 'wide');
    assert.deepEqual(classify('PowerShell', { command: 'ckit draft put' }, { sessionId: id }), {
      ...claimed,
      watch: false,
    });
    // A session without a draft, or a line nobody is known for, runs like any script.
    assert.equal(line('ckit draft put', 'eeeeeeee-0000-4000-8000-000000000005').kind, 'other');
    assert.equal(line('ckit draft put', null).kind, 'other');
    assert.equal(line('ckit draft status').kind, 'look');
    assert.equal(line(`ckit draft take src/b.ts --to ${path.join(base, 'pad')}`).kind, 'look');
    assert.equal(line('ckit draft drop').kind, 'look');
  });
});

describe('classify: other tools', () => {
  test('an edit claims its file when that is part of this checkout', () => {
    const file = path.join(root, 'src', 'a.ts');
    for (const tool of ['Edit', 'Write', 'MultiEdit'])
      assert.deepEqual(classify(tool, { file_path: file }), {
        kind: 'files',
        claims: ['src/a.ts'],
        watch: false,
      });
    assert.deepEqual(classify('NotebookEdit', { notebook_path: file }).claims, ['src/a.ts']);
    assert.equal(classify('Edit', { file_path: path.join(base, 'elsewhere.ts') }).kind, 'look');
    const nested = path.join(root, 'trees', 'fix', 'a.ts');
    assert.equal(classify('Edit', { file_path: nested }).kind, 'look');
    assert.equal(classify('Edit', {}).kind, 'look');
  });

  test('a tool that changes nothing only looks', () => {
    assert.equal(classify('Read', { file_path: path.join(root, 'src', 'a.ts') }).kind, 'look');
    assert.equal(classify('Grep', { pattern: 'x' }).kind, 'look');
  });

  test('a PowerShell line is sorted the same way, but never watched', () => {
    const shell = (command) => classify('PowerShell', { command }, { cwd: root });
    assert.equal(shell('Get-Content src/a.ts').kind, 'look');
    assert.deepEqual(shell('git pull'), { kind: 'wide', claims: [], watch: false });
    assert.equal(shell('npm test').watch, false);
    assert.deepEqual(shell('Set-Content -Path src/a.ts -Value 1'), {
      kind: 'files',
      claims: ['src/a.ts'],
      watch: false,
    });
  });
});
