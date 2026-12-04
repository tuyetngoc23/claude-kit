// Run: node --test src/lib/git-facts.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { gitFacts, isTrue, setting } from './git-facts.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-git-facts-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const source = path.join(base, 'source');
const work = path.join(base, 'work');
const second = path.join(base, 'second-tree');
const empty = path.join(base, 'empty');
const plain = path.join(base, 'plain');

function git(dir, ...args) {
  const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function identity(dir) {
  git(dir, 'config', 'user.email', 'fixture@example.com');
  git(dir, 'config', 'user.name', 'fixture');
}

// A remote whose default branch is `trunk`, a clone of it with a working branch, a second work
// tree, a repository without a commit and a directory that is no repository.
fs.mkdirSync(source);
git(base, 'init', '-q', '-b', 'trunk', source);
identity(source);
write(source, 'src/a.ts', 'export const a = 1;\n');
write(source, 'docs/b.md', 'b\n');
git(source, 'add', '.');
git(source, 'commit', '-q', '-m', 'init');
git(source, 'branch', 'feat/one');
git(source, 'tag', 'v1');
git(base, 'clone', '-q', source, work);
identity(work);
git(work, 'checkout', '-q', '-b', 'feat/one', 'origin/feat/one');
git(work, 'branch', 'local-only');
git(work, 'worktree', 'add', '-q', '-b', 'side', second);
git(base, 'init', '-q', '-b', 'main', empty);
fs.mkdirSync(plain);

describe('where a directory is', () => {
  test('a missing directory, a plain one and a repository are told apart', () => {
    assert.deepEqual(gitFacts(path.join(base, 'nowhere')).location(), {
      exists: false,
      top: null,
      gitDir: null,
    });
    assert.deepEqual(gitFacts(plain).location(), { exists: true, top: null, gitDir: null });
    assert.deepEqual(gitFacts(work).location(), {
      exists: true,
      top: work,
      gitDir: path.join(work, '.git'),
    });
  });

  test('a subdirectory belongs to the top level above it', () => {
    assert.equal(gitFacts(path.join(work, 'src')).location().top, work);
  });

  test('inside .git there is a repository but no work tree', () => {
    const inside = gitFacts(path.join(work, '.git')).location();
    assert.equal(inside.top, null);
    assert.equal(inside.gitDir, path.join(work, '.git'));
  });
});

describe('the current branch', () => {
  test('a branch is named in full and in short', () => {
    assert.deepEqual(gitFacts(work).head(), {
      ref: 'refs/heads/feat/one',
      branch: 'feat/one',
      detached: false,
      known: true,
    });
  });

  test('a tag of the same name does not change the name of the branch', () => {
    git(work, 'tag', 'feat/one');
    assert.equal(gitFacts(work).head().branch, 'feat/one');
    git(work, 'tag', '-d', 'feat/one');
  });

  test('a detached HEAD has no branch', () => {
    git(second, 'checkout', '-q', '--detach');
    assert.deepEqual(gitFacts(second).head(), {
      ref: null,
      branch: null,
      detached: true,
      known: true,
    });
    git(second, 'checkout', '-q', 'side');
  });

  test('a repository without a commit has a branch and is unborn', () => {
    assert.equal(gitFacts(empty).head().branch, 'main');
    assert.equal(gitFacts(empty).unborn(), true);
    assert.equal(gitFacts(work).unborn(), false);
  });

  test('outside a repository nothing is known', () => {
    assert.equal(gitFacts(plain).head().known, false);
  });
});

describe('one branch', () => {
  test('its upstream is given as ref, remote and name on the remote', () => {
    assert.deepEqual(gitFacts(work).branch('feat/one'), {
      exists: true,
      upstream: 'refs/remotes/origin/feat/one',
      upstreamRemote: 'origin',
      upstreamRef: 'refs/heads/feat/one',
      worktree: work,
    });
  });

  test('a branch without upstream, and one that does not exist', () => {
    const local = gitFacts(work).branch('local-only');
    assert.deepEqual([local.exists, local.upstream, local.worktree], [true, '', '']);
    assert.equal(gitFacts(work).branch('missing').exists, false);
    assert.equal(gitFacts(work).branch('feat').exists, false);
  });

  test('a branch open in another work tree names that work tree', () => {
    assert.equal(gitFacts(work).branch('side').worktree, second);
  });
});

describe('config, remotes and names', () => {
  test('nothing set gives no settings', () => {
    const facts = gitFacts(empty);
    assert.equal(facts.config().size, 0);
    assert.equal(setting(facts, 'push.default'), null);
    assert.deepEqual(facts.remotes(), []);
    assert.deepEqual(facts.remoteDefaults(), []);
  });

  test('the settings the rules need are read, the last value winning', () => {
    git(work, 'config', 'push.default', 'upstream');
    git(work, 'config', 'pull.rebase', 'true');
    git(work, 'config', '--add', 'remote.origin.push', 'refs/heads/a:refs/heads/b');
    git(work, 'config', 'branch.feat/one.rebase', 'false');
    const facts = gitFacts(work);
    assert.equal(setting(facts, 'push.default'), 'upstream');
    assert.equal(isTrue(setting(facts, 'pull.rebase')), true);
    assert.equal(isTrue(setting(facts, 'branch.feat/one.rebase')), false);
    assert.equal(setting(facts, 'branch.feat/one.remote'), 'origin');
    assert.equal(facts.config().has('remote.origin.push'), true);
    assert.equal(setting(facts, 'user.name'), null);
    for (const key of ['push.default', 'pull.rebase', 'remote.origin.push'])
      git(work, 'config', '--unset-all', key);
    git(work, 'config', '--unset', 'branch.feat/one.rebase');
  });

  test('isTrue reads the spellings git accepts', () => {
    for (const value of ['true', 'TRUE', 'yes', 'on', '1']) assert.equal(isTrue(value), true);
    for (const value of ['false', 'no', '0', '', null, undefined])
      assert.equal(isTrue(value), false);
  });

  test('the remote and its default branch', () => {
    assert.deepEqual(gitFacts(work).remotes(), ['origin']);
    assert.deepEqual(gitFacts(work).remoteDefaults(), ['trunk']);
  });

  test('a short name is a branch, a tag, a remote branch or nothing', () => {
    const facts = gitFacts(work);
    assert.deepEqual(facts.kind('feat/one'), { branch: true, tag: false, remote: false });
    assert.deepEqual(facts.kind('v1'), { branch: false, tag: true, remote: false });
    assert.deepEqual(facts.kind('origin/trunk'), { branch: false, tag: false, remote: true });
    assert.deepEqual(facts.kind('feat'), { branch: false, tag: false, remote: false });
  });

  test('a commit is told from a word that is none, an option included', () => {
    const facts = gitFacts(work);
    assert.equal(facts.isCommit('HEAD'), true);
    assert.equal(facts.isCommit('origin/trunk'), true);
    assert.equal(facts.isCommit('src/a.ts'), false);
    assert.equal(facts.isCommit('--hard'), false);
  });
});

describe('what is pushed and what is in progress', () => {
  test('a commit the remote has is pushed, a new local one is not', () => {
    assert.equal(gitFacts(work).pushed('HEAD'), true);
    write(work, 'src/a.ts', 'export const a = 2;\n');
    git(work, 'commit', '-q', '-am', 'local');
    assert.equal(gitFacts(work).pushed('HEAD'), false);
    assert.equal(gitFacts(work).pushed('no-such-rev'), true);
  });

  test('a merge, a pick and a rebase in progress are seen in the git directory', () => {
    const quiet = gitFacts(work).operation();
    assert.deepEqual(quiet, {
      rebase: false,
      rebaseBranch: null,
      merge: false,
      pick: false,
      revert: false,
    });
    const gitDir = path.join(work, '.git');
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'x\n');
    fs.mkdirSync(path.join(gitDir, 'rebase-merge'));
    fs.writeFileSync(path.join(gitDir, 'rebase-merge', 'head-name'), 'refs/heads/feat/one\n');
    const busy = gitFacts(work).operation();
    assert.deepEqual([busy.merge, busy.rebase, busy.rebaseBranch], [true, true, 'feat/one']);
    fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));
    fs.rmSync(path.join(gitDir, 'rebase-merge'), { recursive: true });
  });
});

describe('lists of files', () => {
  test('status, the index and tracked files, with paths from the top level', () => {
    write(work, 'src/a.ts', 'export const a = 3;\n');
    write(work, 'src/new.ts', 'export const n = 1;\n');
    write(work, 'docs/b.md', 'b2\n');
    git(work, 'add', 'docs/b.md');
    const facts = gitFacts(work);
    assert.deepEqual(
      facts
        .status()
        .map(({ code, path: file }) => `${code}|${file}`)
        .sort(),
      [' M|src/a.ts', '??|src/new.ts', 'M |docs/b.md'],
    );
    assert.deepEqual(
      facts.status([], 'no').map((entry) => entry.path),
      ['docs/b.md', 'src/a.ts'],
    );
    assert.deepEqual(facts.changedNames(['--cached']), ['docs/b.md']);
    assert.deepEqual(facts.changedNames(['HEAD', '--', 'src']), ['src/a.ts']);
    assert.deepEqual(facts.tracked(['docs']), ['docs/b.md']);
  });

  test('a pathspec is read from the directory the command runs in', () => {
    const inSrc = gitFacts(path.join(work, 'src'));
    assert.deepEqual(
      inSrc
        .status(['.'])
        .map((entry) => entry.path)
        .sort(),
      ['src/a.ts', 'src/new.ts'],
    );
    assert.deepEqual(inSrc.tracked(['.']), ['src/a.ts']);
    assert.equal(inSrc.exists('a.ts'), true);
    assert.equal(inSrc.exists('zzz.ts'), false);
  });

  test('outside a repository the lists are null, not empty', () => {
    assert.equal(gitFacts(plain).status(), null);
    assert.equal(gitFacts(plain).changedNames(['--cached']), null);
  });
});

describe('the time limit', () => {
  test('each question is asked once', () => {
    let calls = 0;
    const read = () => (calls++, { status: 0, out: 'origin\n' });
    const facts = gitFacts(work, { read });
    facts.remotes();
    facts.remotes();
    assert.equal(calls, 1);
  });

  test('once the budget is spent git is no longer asked and the facts say so', () => {
    let now = 0;
    let calls = 0;
    const read = (dir, args, { timeout }) => {
      calls++;
      assert.ok(timeout <= 1500 && timeout > 0);
      now += 2000;
      return { status: 0, out: 'origin\n' };
    };
    const facts = gitFacts(work, { read, clock: () => now, budgetMs: 3000 });
    assert.deepEqual(facts.remotes(), ['origin']);
    assert.equal(facts.timedOut, false);
    facts.head();
    assert.equal(calls, 2);
    assert.equal(facts.unborn(), false);
    assert.equal(calls, 2);
    assert.equal(facts.timedOut, true);
    assert.equal(facts.status(), null);
  });

  test('a question git does not answer marks the facts too', () => {
    const facts = gitFacts(work, { read: () => ({ status: null, out: '' }) });
    assert.equal(facts.head().known, false);
    assert.equal(facts.pushed('HEAD'), true);
    assert.equal(facts.timedOut, true);
  });
});
