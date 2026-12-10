// Run: node --test src/lib/root.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-root-')));
const plain = path.join(base, 'plain');
const repo = path.join(base, 'repo');
fs.mkdirSync(path.join(plain, 'pkg', 'src', 'deep'), { recursive: true });
fs.mkdirSync(path.join(plain, 'loose'), { recursive: true });
fs.writeFileSync(path.join(plain, 'pkg', 'package.json'), '{"name":"pkg"}');
fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
spawnSync('git', ['init', '-q', repo]);
process.env.CLAUDE_KIT_ROOT = plain;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const root = await import('./root.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('root', () => {
  test('CLAUDE_KIT_ROOT wins and a plain directory is not a git root', () => {
    assert.equal(root.ROOT, root.canonical(plain));
    assert.equal(root.IN_GIT, false);
    assert.match(root.projectHash(), /^[0-9a-f]{12}$/);
    assert.notEqual(root.projectHash(), root.projectHash(repo));
    assert.equal(root.projectHash(), root.shortHash(root.ROOT));
    assert.equal(root.shortHash('a'), 'ca978112ca1b');
  });

  test('resolveRoot falls back to the git top level of the directory', () => {
    assert.equal(root.resolveRoot({ cwd: path.join(repo, 'sub'), env: {} }), root.canonical(repo));
    assert.equal(
      root.resolveRoot({ cwd: repo, env: { CLAUDE_KIT_ROOT: plain } }),
      root.canonical(plain),
    );
    assert.equal(
      root.resolveRoot({ cwd: path.join(plain, 'loose'), env: {} }),
      root.canonical(path.join(plain, 'loose')),
    );
    assert.equal(root.gitToplevel(plain), null);
  });

  test('state and config dirs follow the environment', () => {
    assert.equal(root.STATE_DIR, path.join(base, 'state'));
    assert.equal(root.CONFIG_DIR, path.join(base, 'config'));
    assert.equal(root.PROJECT_STATE_DIR, path.join(base, 'state', 'projects', root.projectHash()));
    assert.equal(root.SESSIONS_DIR, path.join(root.PROJECT_STATE_DIR, 'sessions'));
    assert.equal(
      root.projectConfigFile(),
      path.join(base, 'config', 'projects', `${root.projectHash()}.json`),
    );
    assert.equal(
      root.projectConfigDir(),
      path.join(base, 'config', 'projects', root.projectHash()),
    );
    root.ensureProjectState();
    assert.ok(fs.existsSync(root.SESSIONS_DIR));
    assert.equal(
      fs.readFileSync(path.join(root.PROJECT_STATE_DIR, 'root'), 'utf8').trim(),
      root.ROOT,
    );
  });

  test('the session started at the root unless the context is the one of another clone', () => {
    assert.equal(root.AWAY, false);
    assert.equal(root.SESSION_ROOT, root.ROOT);
    assert.equal(root.OWN_SESSIONS_DIR, root.SESSIONS_DIR);
    const names = ['ROOT', 'SESSION_ROOT', 'AWAY', 'SESSIONS_DIR', 'OWN_SESSIONS_DIR'];
    const url = new URL('./root.mjs', import.meta.url).href;
    const code = `const root = await import(${JSON.stringify(url)});
      console.log(JSON.stringify(${JSON.stringify(names)}.map((name) => root[name])));`;
    const env = { ...process.env, CLAUDE_KIT_ROOT: repo, CLAUDE_KIT_AWAY_FROM: plain };
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env,
    });
    const state = path.join(base, 'state', 'projects');
    assert.deepEqual(JSON.parse(run.stdout), [
      root.canonical(repo),
      root.ROOT,
      true,
      path.join(state, root.projectHash(repo), 'sessions'),
      root.SESSIONS_DIR,
    ]);
  });

  test('package directories resolve to the nearest package.json, else the root', () => {
    const pkg = path.join(root.ROOT, 'pkg');
    assert.equal(root.packageDirOf(path.join(pkg, 'src', 'deep')), pkg);
    assert.equal(root.nearestPackageDir(path.join(pkg, 'src', 'deep', 'x.ts')), pkg);
    assert.equal(root.nearestPackageDir(path.join(root.ROOT, 'loose', 'x.ts')), root.ROOT);
    assert.equal(root.packageDirOf(root.ROOT), root.ROOT);
    assert.deepEqual(root.packageJson(pkg), { name: 'pkg' });
    assert.deepEqual(root.packageJson(path.join(root.ROOT, 'loose')), {});
  });

  test('helpers', () => {
    assert.equal(root.isUnderRoot(path.join(root.ROOT, 'a')), true);
    assert.equal(root.isUnderRoot(path.join(base, 'elsewhere')), false);
    assert.equal(root.toPosix(['a', 'b'].join(path.sep)), 'a/b');
    assert.equal(root.sessionIdFromEnv({ CLAUDE_SESSION_ID: 'short' }), null);
    assert.equal(
      root.sessionIdFromEnv({ CLAUDE_SESSION_ID: 'abcdef12-3456-7890' }),
      'abcdef12-3456-7890',
    );
    assert.equal(
      root.sessionIdFromEnv({ CLAUDE_CODE_SESSION_ID: 'abcdef12-3456-7890' }),
      'abcdef12-3456-7890',
    );
    assert.equal(root.sessionIdFromEnv({}), null);
    assert.equal(root.shellQuote("a'b"), "'a'\\''b'");
  });
});

describe('the root in the shell of a session that follows the checkout it stands in', () => {
  const other = path.join(base, 'other');
  const outside = path.join(base, 'scratch');
  fs.mkdirSync(path.join(other, 'sub'), { recursive: true });
  fs.mkdirSync(outside);
  spawnSync('git', ['init', '-q', other]);
  const shell = { CLAUDE_KIT_SESSION_ROOT: repo };
  const inOther = path.join(other, 'sub');

  test('where ckit works, by what the environment holds and where the shell stands', () => {
    const cases = [
      ['a root on the command line wins', { ...shell, CLAUDE_KIT_ROOT: plain }, inOther, plain],
      ['where the session started', shell, repo, repo],
      ['below where the session started', shell, path.join(repo, 'sub'), repo],
      ['in another checkout', shell, inOther, other],
      ['outside every checkout', shell, outside, repo],
      ['a hook has the project directory', { ...shell, CLAUDE_PROJECT_DIR: repo }, inOther, repo],
      ['a shell with a pinned root', { CLAUDE_KIT_ROOT: repo }, inOther, repo],
      ['no session', {}, inOther, other],
    ];
    for (const [name, env, cwd, want] of cases)
      assert.equal(root.resolveRoot({ cwd, env }), root.canonical(want), name);
  });

  test('git is asked only about a folder outside where the session started', () => {
    const asked = [];
    const top = (dir) => {
      asked.push(dir);
      return dir === inOther ? other : null;
    };
    assert.equal(root.rootInShell(repo, repo, top), repo);
    assert.equal(root.rootInShell(repo, path.join(repo, 'sub'), top), repo);
    assert.equal(root.rootInShell(repo, inOther, top), other);
    assert.equal(root.rootInShell(repo, outside, top), repo);
    assert.deepEqual(asked, [inOther, outside]);
  });

  test('what belongs to the session stays with the directory it started in', () => {
    const names = ['ROOT', 'GIT_ROOT', 'SESSION_ROOT', 'AWAY', 'SESSIONS_DIR', 'OWN_SESSIONS_DIR'];
    const url = new URL('./root.mjs', import.meta.url).href;
    const code = `const root = await import(${JSON.stringify(url)});
      console.log(JSON.stringify(${JSON.stringify(names)}.map((name) => root[name])));`;
    const env = { ...process.env, CLAUDE_KIT_SESSION_ROOT: plain };
    for (const name of ['CLAUDE_KIT_ROOT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_KIT_AWAY_FROM'])
      delete env[name];
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      cwd: inOther,
      env,
    });
    const sessions = path.join(base, 'state', 'projects', root.projectHash(other), 'sessions');
    assert.deepEqual(JSON.parse(run.stdout), [
      root.canonical(other),
      root.canonical(other),
      root.ROOT,
      false,
      sessions,
      root.SESSIONS_DIR,
    ]);
  });

  test('the note about the shell of a Claude process', () => {
    assert.equal(root.claudePid({ CLAUDE_PID: '4242' }), 4242);
    assert.equal(root.claudePid({ CLAUDE_PID: 'x' }), process.ppid);
    assert.equal(root.claudePid({}), process.ppid);
    const pid = 4_200_003;
    assert.equal(root.readShell(pid), null);
    root.noteShell({ follows: true, born: '77' }, pid);
    const note = root.readShell(pid);
    assert.deepEqual([note.follows, note.born, note.root], [true, '77', root.ROOT]);
    // A hook of that process reads it; one of another process has a pinned root.
    const url = new URL('./root.mjs', import.meta.url).href;
    const code = `const root = await import(${JSON.stringify(url)});
      console.log(JSON.stringify(root.shellFollows()));`;
    const read = (claude) =>
      spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PID: String(claude) },
      }).stdout.trim();
    assert.equal(read(pid), 'true');
    assert.equal(read(pid + 1), 'false');
    root.dropShell(pid);
    assert.equal(root.readShell(pid), null);
    assert.equal(read(pid), 'false');
  });
});
