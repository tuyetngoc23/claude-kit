// Run: node --test src/lib/checkout-places.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

// The home is the folder above the checkouts, so `~/clone` and `$HOME/clone` are spellings to read.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-places-')));
const root = path.join(base, 'repo');
const clone = path.join(base, 'clone');
const more = ['two', 'three', 'four'].map((name) => path.join(base, 'more', name));
const foreign = path.join(base, 'foreign');
const nested = path.join(root, 'trees', 'fix');
const spaced = path.join(base, 'with space');
const scratch = path.join(base, 'scratch');
const tree = path.join(base, 'tree');
const ORIGIN = 'https://git.example.com/team/app.git';
const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const init = (dir, remote) => {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', remote);
};
for (const dir of [root, clone, ...more, nested, spaced]) init(dir, ORIGIN);
init(foreign, 'https://git.example.com/team/other.git');
fs.mkdirSync(scratch);
fs.symlinkSync(clone, path.join(base, 'link'));
git(
  root,
  '-c',
  'user.email=fixture@example.com',
  '-c',
  'user.name=fixture',
  'commit',
  '-q',
  '--allow-empty',
  '-m',
  'init',
);
git(root, 'worktree', 'add', '-q', '-b', 'tree', tree);

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const { placesOf } = await import('./checkout-places.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const bash = (command, options) => placesOf('Bash', { command }, { root, home: base, ...options });
const edit = (file, tool = 'Edit') => placesOf(tool, { file_path: file }, { root, home: base });
// Every line that does not name exactly these places, so one run lists them all.
const wrong = (lines, places) =>
  lines
    .filter((line) => bash(line).join() !== places.join())
    .map((line) => `${bash(line)}: ${line}`);

describe('the clones an edit names', () => {
  test('the clone the file lies in, also for a file in a folder that is not there yet', () => {
    assert.deepEqual(edit(path.join(clone, 'src', 'x.ts')), [clone]);
    assert.deepEqual(edit(path.join(clone, 'new', 'deep', 'x.ts'), 'Write'), [clone]);
    assert.deepEqual(edit(path.join(clone, 'src', 'x.ts'), 'MultiEdit'), [clone]);
    const notebook = { notebook_path: path.join(clone, 'a.ipynb') };
    assert.deepEqual(placesOf('NotebookEdit', notebook, { root }), [clone]);
    assert.deepEqual(placesOf('Edit', { file_path: '../clone/src/x.ts' }, { root }), [clone]);
    assert.deepEqual(edit(path.join(base, 'link', 'src', 'x.ts')), [clone]);
    assert.deepEqual(edit(path.join(tree, 'src', 'x.ts')), [tree]);
  });

  test('none for the checkout of the session, one below it, another repository or no checkout', () => {
    assert.deepEqual(edit(path.join(root, 'src', 'x.ts')), []);
    assert.deepEqual(edit(path.join(nested, 'src', 'x.ts')), []);
    assert.deepEqual(edit(path.join(foreign, 'src', 'x.ts')), []);
    assert.deepEqual(edit(path.join(scratch, 'notes.md')), []);
    assert.deepEqual(placesOf('Edit', {}, { root }), []);
    assert.deepEqual(
      placesOf('Read', { file_path: path.join(clone, 'src', 'x.ts') }, { root }),
      [],
    );
  });

  test('a session that started outside a repository, or below the top of one', () => {
    const file = { file_path: path.join(clone, 'src', 'x.ts') };
    assert.deepEqual(placesOf('Edit', file, { root: scratch }), []);
    const below = { root: path.join(clone, 'src'), gitRoot: clone };
    assert.deepEqual(placesOf('Edit', file, below), []);
    assert.deepEqual(placesOf('Edit', { file_path: path.join(clone, 'README.md') }, below), []);
    assert.deepEqual(placesOf('Edit', { file_path: path.join(root, 'src', 'x.ts') }, below), [
      root,
    ]);
  });
});

describe('the clones a shell line names', () => {
  test('by every spelling of a path into the clone', () => {
    const lines = [
      `cd ${clone} && npm test`,
      `cd ~/clone && sed -i s/a/b/ src/x.ts`,
      `cd $HOME/clone && make`,
      `cd "\${HOME}/clone" && make`,
      `cd "$HOME"/clone && make`,
      `cd '${clone}'/src && make`,
      `git -C ${clone} commit -m x`,
      `git -C ../clone add src/x.ts`,
      `cd .. && cd clone && npm test`,
      `cd ..; cd clone/src; make`,
      `(cd ../clone; npm run build)`,
      `V=${clone}; cd $V; make`,
      `echo done > ${clone}/out.txt`,
      `echo done >>${clone}/out.txt`,
      `python3 - <<'PY'\nopen('${clone}/src/x.ts', 'w').write('x')\nPY`,
      `npm --prefix=${clone} test`,
      `cp src/a.ts ${clone}/src/$name.ts`,
      `node ${clone}/scripts/run.mjs`,
      `for f in ${clone}/src/*.ts; do sed -i s/a/b/ "$f"; done`,
      `cd ${base}/link && make`,
      `cd $PWD/../clone && make`,
    ];
    assert.deepEqual(wrong(lines, [clone]), []);
  });

  test('a line that only reads names none', () => {
    const lines = [
      `cat ${clone}/src/x.ts`,
      `git -C ${clone} status --short`,
      `cd ${clone} && git log --oneline | head -5`,
      `cd ${clone} && git branch --show-current; git remote -v`,
      `ls ~/clone; grep -rn x $HOME/clone/src`,
      `cd ${clone} && ckit queue`,
    ];
    assert.deepEqual(wrong(lines, []), []);
  });

  test('for a queue a git command that changes no working file reads, for a guard it does not', () => {
    const lines = [
      `git -C ${clone} commit -m x`,
      `cd ${clone} && git add -A && git commit -m x && git push`,
      `cd ${clone} && git restore --staged src/x.ts`,
    ];
    for (const line of lines) {
      assert.deepEqual(bash(line), [clone], line);
      assert.deepEqual(bash(line, { forQueue: true }), [], line);
    }
    const tree = `cd ${clone} && git checkout -b fix`;
    assert.deepEqual(bash(tree, { forQueue: true }), [clone]);
    assert.deepEqual(bash(`cd ${clone} && ckit stage`, { forQueue: true }), [clone]);
  });

  test('none for the checkout of the session, one below it, another repository or scratch', () => {
    const lines = [
      'npm test',
      `sed -i s/a/b/ src/x.ts`,
      `cd ${root}/src && make`,
      `cd trees/fix && git commit -m x`,
      `cd ${nested} && make`,
      `cd ${foreign} && make`,
      `cd ${scratch} && node run.mjs > out.txt`,
      `cd .. && make`,
      `cd nowhere/at/all && make`,
      `curl -s https://example.com/team/app > ${scratch}/page.html`,
    ];
    assert.deepEqual(wrong(lines, []), []);
    assert.deepEqual(placesOf('PowerShell', { command: `cd ${clone}; npm test` }, { root }), []);
  });

  test('a path with a space is read inside its quotes', () => {
    assert.deepEqual(bash(`cd "${spaced}" && make`), [spaced]);
    assert.deepEqual(bash(`touch '${spaced}/src/x.ts'`), [spaced]);
  });

  test('the folder the call starts in counts, and a relative path is read from it', () => {
    assert.deepEqual(bash('make', { cwd: clone }), [clone]);
    assert.deepEqual(bash('make', { cwd: path.join(clone, 'src') }), [clone]);
    assert.deepEqual(bash('make', { cwd: path.join(root, 'src') }), []);
    assert.deepEqual(bash('cd ../../clone && make', { cwd: path.join(root, 'src') }), [clone]);
    assert.deepEqual(bash('cat x.ts', { cwd: clone }), []);
  });

  test('at most three clones, in the order the line names them', () => {
    const line = `touch ${more[1]}/a ${more[0]}/b ${clone}/c ${more[2]}/d`;
    assert.deepEqual(bash(line), [more[1], more[0], clone]);
    assert.deepEqual(bash(line, { limit: 1 }), [more[1]]);
    assert.deepEqual(bash(`touch ${clone}/a ${clone}/b; cd ${clone} && make`), [clone]);
  });
});
