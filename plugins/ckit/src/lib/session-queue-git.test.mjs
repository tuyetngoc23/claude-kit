// Run: node --test src/lib/session-queue-git.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { chunks, pendingWork } from './session-queue-git.mjs';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-git-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function git(dir, ...args) {
  const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function repo(name, { remote = true } = {}) {
  const dir = path.join(base, name);
  git(base, 'init', '-q', '-b', 'main', dir);
  git(dir, 'config', 'user.email', 'fixture@example.com');
  git(dir, 'config', 'user.name', 'fixture');
  write(dir, 'src/a.ts', 'export const a = 1;\n');
  write(dir, 'src/b.ts', 'export const b = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  if (!remote) return dir;
  const bare = path.join(base, `${name}.git`);
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

describe('chunks', () => {
  test('keeps the order and cuts by count and by size', () => {
    assert.deepEqual(chunks([]), []);
    assert.deepEqual(chunks(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
    assert.deepEqual(chunks(['aaaa', 'bbbb', 'c'], 10, 10), [['aaaa', 'bbbb'], ['c']]);
    assert.deepEqual(chunks(['a-name-longer-than-the-limit'], 10, 4), [
      ['a-name-longer-than-the-limit'],
    ]);
  });
});

describe('pendingWork', () => {
  const dir = repo('app');

  test('nothing to ask about is clear, and so are committed and pushed files', () => {
    assert.deepEqual(pendingWork(dir, []), { state: 'clear' });
    assert.deepEqual(pendingWork(dir, ['src/a.ts', 'src/b.ts']), { state: 'clear' });
  });

  test('a changed file is uncommitted, and only the files asked about count', () => {
    write(dir, 'src/a.ts', 'export const a = 2;\n');
    assert.deepEqual(pendingWork(dir, ['src/a.ts', 'src/b.ts']), {
      state: 'pending',
      kind: 'uncommitted',
      files: ['src/a.ts'],
    });
    assert.deepEqual(pendingWork(dir, ['src/b.ts']), { state: 'clear' });
  });

  test('a new file and a staged file are uncommitted', () => {
    write(dir, 'src/new.ts', 'export const n = 1;\n');
    assert.deepEqual(pendingWork(dir, ['src/new.ts']).files, ['src/new.ts']);
    git(dir, 'add', 'src/new.ts');
    assert.equal(pendingWork(dir, ['src/new.ts']).kind, 'uncommitted');
  });

  test('a commit no remote has is unpushed until it is pushed', () => {
    git(dir, 'add', 'src/a.ts', 'src/new.ts');
    git(dir, 'commit', '-q', '-m', 'change');
    const before = pendingWork(dir, ['src/a.ts', 'src/b.ts', 'src/new.ts']);
    assert.equal(before.state, 'pending');
    assert.equal(before.kind, 'unpushed');
    assert.deepEqual(before.files.sort(), ['src/a.ts', 'src/new.ts']);
    git(dir, 'push', '-q', 'origin', 'main');
    assert.deepEqual(pendingWork(dir, ['src/a.ts', 'src/new.ts']), { state: 'clear' });
  });

  test('a file that was removed again leaves nothing behind', () => {
    write(dir, 'src/tmp.ts', 'x\n');
    fs.rmSync(path.join(dir, 'src/tmp.ts'));
    assert.deepEqual(pendingWork(dir, ['src/tmp.ts']), { state: 'clear' });
  });

  test('a path with pattern characters is read literally', () => {
    write(dir, 'app/[id]/page.tsx', 'export default 1;\n');
    write(dir, 'app/i/page.tsx', 'export default 2;\n');
    git(dir, 'add', 'app');
    git(dir, 'commit', '-q', '-m', 'pages');
    git(dir, 'push', '-q', 'origin', 'main');
    write(dir, 'app/i/page.tsx', 'export default 3;\n');
    assert.deepEqual(pendingWork(dir, ['app/[id]/page.tsx']), { state: 'clear' });
    assert.deepEqual(pendingWork(dir, ['app/i/page.tsx']).files, ['app/i/page.tsx']);
    git(dir, 'checkout', '-q', '--', 'app/i/page.tsx');
  });

  test('pathspec settings of the environment do not break the question', () => {
    process.env.GIT_GLOB_PATHSPECS = '1';
    try {
      assert.deepEqual(pendingWork(dir, ['src/a.ts']), { state: 'clear' });
    } finally {
      delete process.env.GIT_GLOB_PATHSPECS;
    }
  });

  test('many paths are asked about in parts', () => {
    const many = Array.from({ length: 2500 }, (_, i) => `gen/file-${i}.ts`);
    write(dir, many[2400], 'x\n');
    const found = pendingWork(dir, many, { timeoutMs: 20_000 });
    assert.deepEqual(found.files, [many[2400]]);
    fs.rmSync(path.join(dir, 'gen'), { recursive: true });
  });

  test('without a remote a committed file is clear', () => {
    const local = repo('local', { remote: false });
    assert.deepEqual(pendingWork(local, ['src/a.ts']), { state: 'clear' });
    write(local, 'src/a.ts', 'export const a = 3;\n');
    assert.equal(pendingWork(local, ['src/a.ts']).kind, 'uncommitted');
  });

  test('a file two sessions changed waits only for those that still have a part in it', () => {
    write(dir, 'src/a.ts', 'export const a = 4;\n');
    write(dir, 'src/b.ts', 'export const b = 4;\n');
    const asked = [];
    // The ledger of src/a.ts: `one` has a part left in it, `two` has not; src/b.ts has none.
    const ledger = (rel, sessions) => {
      asked.push(rel);
      return rel === 'src/a.ts' ? sessions.includes('one') : null;
    };
    try {
      const files = ['src/a.ts', 'src/b.ts'];
      assert.deepEqual(pendingWork(dir, files, { sessions: ['one'], ledger }).files, files);
      assert.deepEqual(pendingWork(dir, files, { sessions: ['two'], ledger }).files, ['src/b.ts']);
      assert.deepEqual(pendingWork(dir, ['src/a.ts'], { sessions: ['two'], ledger }), {
        state: 'clear',
      });
      assert.deepEqual(asked, ['src/a.ts', 'src/b.ts', 'src/a.ts', 'src/b.ts', 'src/a.ts']);
      // Without the sessions nobody is asked, and a ledger that fails says nothing.
      assert.deepEqual(pendingWork(dir, ['src/a.ts'], { ledger }).files, ['src/a.ts']);
      const broken = () => {
        throw new Error('unreadable');
      };
      const kept = pendingWork(dir, ['src/a.ts'], { sessions: ['two'], ledger: broken });
      assert.deepEqual(kept.files, ['src/a.ts']);
      assert.equal(asked.length, 5);
    } finally {
      git(dir, 'checkout', '-q', '--', '.');
    }
  });

  test('git that fails is an error, git that does not answer in time is unknown', () => {
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    assert.equal(pendingWork(plain, ['a.ts']).state, 'error');
    const slow = () => ({ status: null, out: '' });
    assert.deepEqual(pendingWork(dir, ['src/a.ts'], { run: slow }), { state: 'unknown' });
    assert.deepEqual(pendingWork(dir, ['src/a.ts'], { timeoutMs: 0 }), { state: 'unknown' });
  });
});
