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
