// Run: node --test src/lib/session-queue-lookup.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-lookup-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'trees', 'fix', 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'trees', 'fix', '.git'), 'gitdir: elsewhere\n');
after(() => fs.rmSync(base, { recursive: true, force: true }));

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const { looksOnly, powershellLooks, shellLooks } = await import('./session-queue-lookup.mjs');

const outsideFile = path.join(base, 'elsewhere', 'out.txt');

describe('shellLooks', () => {
  const LOOKS = [
    'ls -la src',
    'cat package.json | head -20',
    'grep -rn "foo" src && wc -l src/a.ts',
    'git status --short',
    'git -C . log --oneline -5',
    'git diff HEAD~1 -- src/a.ts',
    'git --version',
    'git add src/a.ts',
    'git commit -m "fix" -- src/a.ts',
    'git add src/a.ts && git commit -m "fix" -- src/a.ts && git push -u origin HEAD',
    'git fetch origin',
    'ckit queue',
    'ckit queue status --json',
    'ckit queue release',
    'ckit verify --help',
    'ckit guard status 2>&1 | head -3',
    'ckit cache clean --older 3',
    'node /opt/plugins/ckit/bin/ckit queue status',
    '(ckit queue 2>&1 || node "/opt/plugins/ckit/bin/ckit" queue 2>&1) | head -20; echo ---; git status --short',
    'ls > /dev/null',
    `git diff > ${outsideFile}`,
    'git apply --cached fix.patch',
    'git restore --staged src/a.ts',
    'git reset -q -- src/a.ts',
    'git rm --cached src/a.ts',
  ];
  for (const command of LOOKS)
    test(`looks: ${command.replace(base, '<tmp>')}`, () => assert.equal(shellLooks(command), true));

  const WAITS = [
    'npm test',
    'node scripts/build.mjs',
    'node /opt/plugins/ckit/bin/ckit verify',
    'node queue',
    'npx prettier --write src',
    'pnpm run format',
    'rm -rf dist',
    'touch src/new.ts',
    'echo x > src/a.ts',
    'cat a.ts >> notes.md',
    'git stash',
    'git checkout -- src/a.ts',
    'git pull --rebase',
    'git reset --hard HEAD~1',
    'git reset HEAD~1',
    'git apply fix.patch',
    'git rm src/a.ts',
    'git status && npm test',
    'ckit verify',
    'ckit guard run --label tests -- npm test',
    'ls > "$OUT"',
    'ls > ../sibling/out.txt',
    '',
  ];
  for (const command of WAITS)
    test(`waits: ${command || '(empty line)'}`, () => assert.equal(shellLooks(command), false));

  test('waits: a file of the checkout that is written through a link', () => {
    const [folder, file] = [path.join(base, 'link'), path.join(base, 'notes.md')];
    fs.writeFileSync(path.join(root, 'notes.md'), 'x\n');
    fs.symlinkSync(root, folder);
    fs.symlinkSync(path.join(root, 'notes.md'), file);
    for (const target of [path.join(folder, 'src', 'new.ts'), file])
      assert.equal(shellLooks(`echo x > ${target}`), false, target);
  });
});

describe('powershellLooks', () => {
  test('waits only for a write the policy can see', () => {
    assert.equal(powershellLooks('Get-ChildItem src', { cwd: root }), true);
    assert.equal(powershellLooks('git status', { cwd: root }), true);
    assert.equal(powershellLooks('git commit -m x -- a.ts', { cwd: root }), true);
    assert.equal(powershellLooks('Set-Content -Path src/a.ts -Value x', { cwd: root }), false);
    assert.equal(powershellLooks('git apply --cached fix.patch', { cwd: root }), true);
    assert.equal(powershellLooks('git stash', { cwd: root }), false);
    assert.equal(powershellLooks('git checkout -- src/a.ts', { cwd: root }), false);
  });

  test('a file in a checkout below the root is not this queue’s', () => {
    const line = 'Set-Content -Path trees/fix/src/a.ts -Value x';
    assert.equal(powershellLooks(line, { cwd: root }), true);
  });
});

describe('looksOnly', () => {
  test('an edit waits when its file is part of this checkout', () => {
    const edit = (file) => looksOnly('Edit', { file_path: file }, { cwd: root });
    assert.equal(edit(path.join(root, 'src', 'a.ts')), false);
    assert.equal(edit('src/a.ts'), false);
    assert.equal(edit(outsideFile), true);
    assert.equal(edit(path.join(root, 'trees', 'fix', 'src', 'a.ts')), true);
    assert.equal(edit(undefined), true);
    for (const tool of ['Write', 'MultiEdit'])
      assert.equal(looksOnly(tool, { file_path: 'src/a.ts' }, { cwd: root }), false);
    assert.equal(looksOnly('NotebookEdit', { notebook_path: 'nb/a.ipynb' }, { cwd: root }), false);
  });

  test('a shell call is judged by its line, another tool never waits', () => {
    assert.equal(looksOnly('Bash', { command: 'git log -3' }), true);
    assert.equal(looksOnly('Bash', { command: 'npm run build' }), false);
    assert.equal(looksOnly('PowerShell', { command: 'git stash' }, { cwd: root }), false);
    assert.equal(looksOnly('Read', { file_path: 'src/a.ts' }), true);
  });

  test('a shell line that works in another clone throughout never waits', () => {
    const other = path.join(base, 'other');
    fs.mkdirSync(path.join(other, 'src'), { recursive: true });
    const line = (command) => looksOnly('Bash', { command }, { cwd: root });
    assert.equal(line(`cd ${other} && npm test`), true);
    assert.equal(line(`cd ${other}; git add -A; git checkout main; npm install`), true);
    assert.equal(line('npm test'), false);
    assert.equal(line(`cd ${other} && npm test; cd ${root} && npm test`), false);
    assert.equal(line(`cd ${other} && cp src/a.ts ${root}/src/a.ts`), false);
    // A shell that stands in the other clone already.
    assert.equal(looksOnly('Bash', { command: 'npm test' }, { cwd: other }), true);
    assert.equal(looksOnly('Grep', { pattern: 'x' }), true);
  });
});
