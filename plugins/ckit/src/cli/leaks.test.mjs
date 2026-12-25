// Run: node --test src/cli/leaks.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-leaks-cli-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const remote = path.join(base, 'remote.git');
const repo = path.join(base, 'repo');
const plain = path.join(base, 'plain');
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// Neither the machine's git config nor the session this test runs in may reach the fixture.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  CLAUDE_KIT_ROOT: repo,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_KIT_GIT_POLICY: '',
  CLAUDE_KIT_NO_SYSTEMD: '1',
  // `ckit stage --check` type-checks in its own process here: on a machine with little free
  // memory the guard would keep the compiler waiting, and the test with it.
  CLAUDE_KIT_MEMORY_GUARD: 'off',
  CLAUDE_SESSION_ID: '',
};
function git(...args) {
  const run = spawnSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}
function write(rel, text) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
}
function ckit(args, extra = {}) {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd: extra.CLAUDE_KIT_ROOT ?? repo,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}
const leaks = (...args) => ckit(['leaks', ...args]);

// Every sample is put together at run time: the repository's own check reads this file too.
const KEY = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
const SECRETS = 'secrets only: no remote on a public host';

spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
spawnSync('git', ['clone', '-q', remote, repo], { env });
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
write('src/a.ts', 'export const a = 1;\n');
git('add', '.');
git('commit', '-q', '-m', 'init');
git('push', '-q', 'origin', 'HEAD:main');
git('checkout', '-q', '-b', 'feat/x');
fs.mkdirSync(plain);

describe('ckit leaks', () => {
  test('a clean checkout has nothing to show', () => {
    const run = leaks();
    assert.deepEqual(
      [run.code, run.out],
      [0, `ckit leaks: nothing found in the uncommitted changes (${SECRETS})\n`],
    );
    assert.equal(leaks('--staged').code, 0);
    assert.equal(leaks('--all').code, 0);
    const none = leaks('--outgoing');
    assert.equal(none.code, 0);
    assert.match(
      none.out,
      /nothing found in the commits that "origin" does not hold yet \(there are none\)/,
    );
  });

  test('an uncommitted change and a new file are listed by place and kind, never by text', () => {
    write('src/a.ts', `export const a = 1;\nexport const id = "${KEY}";\n`);
    write('.env', 'PORT=8080\n');
    const run = leaks();
    assert.equal(run.code, 1);
    assert.deepEqual(run.out.trimEnd().split('\n'), [
      `ckit leaks: 2 finding(s) in the uncommitted changes (${SECRETS})`,
      '  src/a.ts:2  AWS access key',
      '  .env  env file',
    ]);
    assert.doesNotMatch(run.out, new RegExp(KEY));
    // Nothing of it is staged yet.
    assert.equal(leaks('--staged').code, 0);
  });

  test('what is staged is what the next commit adds, and ckit stage says so', () => {
    git('add', 'src/a.ts');
    const run = leaks('--staged');
    assert.equal(run.code, 1);
    assert.match(run.out, /^ckit leaks: 1 finding\(s\) in what is staged /);
    assert.match(run.out, /\n {2}src\/a\.ts:2 {2}AWS access key\n$/);
    const staged = ckit(['stage', '--check']);
    assert.equal(staged.code, 0, staged.err);
    assert.match(
      staged.out,
      /^\[warn\] staged leaks: 1 line\(s\) or file\(s\) that look like secrets or private data; the commit asks the user about them\n {2}src\/a\.ts:2 {2}AWS access key$/m,
    );
  });

  test('a commit that is not pushed yet is named with its author', () => {
    git('commit', '-q', '-m', 'feat: add the id');
    const sha = git('rev-parse', '--short=7', 'HEAD');
    const run = leaks('--outgoing');
    assert.equal(run.code, 1);
    assert.deepEqual(run.out.trimEnd().split('\n'), [
      `ckit leaks: 1 finding(s) in the commit that "origin" does not hold yet (${SECRETS})`,
      `  ${sha} (fixture)  src/a.ts:2  AWS access key`,
    ]);
    assert.equal(leaks('--outgoing', 'origin').out, run.out);
    const json = JSON.parse(leaks('--outgoing', '--json').out);
    assert.equal(json.scope, 'outgoing');
    assert.equal(json.personal, false);
    assert.equal(json.truncated, false);
    assert.deepEqual(
      json.findings.map(({ file, line, kind, klass, commit }) => [
        file,
        line,
        kind,
        klass,
        commit.name,
      ]),
      [['src/a.ts', 2, 'AWS access key', 'secret', 'fixture']],
    );
    // The change is committed: what is left uncommitted is the new file alone.
    assert.match(leaks().out, /^ckit leaks: 1 finding\(s\) in the uncommitted changes /);
    assert.match(leaks('--all').out, /\n {2}src\/a\.ts:2 {2}AWS access key\n/);
  });

  test('personal data counts once the repository goes to a public host', () => {
    const address = ['jane.doe', 'corp-mail.org'].join('@');
    write('docs/who.md', `contact: ${address}\n`);
    assert.doesNotMatch(leaks().out, /e-mail address/);
    git('remote', 'set-url', 'origin', 'https://github.com/o/r.git');
    const run = leaks();
    assert.match(run.out, /\(secrets and personal data: this goes to github\.com\)\n/);
    assert.match(run.out, /\n {2}docs\/who\.md:1 {2}e-mail address\n/);
    git('remote', 'set-url', 'origin', remote);
  });

  test('a file too large to read is said, and the run does not count as clean', () => {
    fs.rmSync(path.join(repo, '.env'));
    fs.rmSync(path.join(repo, 'docs'), { recursive: true });
    write('big.txt', 'a'.repeat(8 * 1024 * 1024 + 1));
    const run = leaks();
    assert.equal(run.code, 2);
    assert.match(run.out, /^ckit leaks: nothing found in the uncommitted changes /);
    assert.match(run.out, /\nNot all of it could be read \(a large or binary file,/);
    fs.rmSync(path.join(repo, 'big.txt'));
    assert.equal(leaks().code, 0);
  });

  test('help, an unknown option and a directory that is no repository', () => {
    const help = leaks('--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit leaks \[--staged \| --outgoing \[<remote>\] \| --all\]/);
    const unknown = leaks('--nope');
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /^ckit leaks: unknown option --nope\n/);
    assert.match(leaks('--staged', '--all').err, /--all \(one scope at a time\)/);
    const outside = ckit(['leaks'], { CLAUDE_KIT_ROOT: plain });
    assert.equal(outside.code, 2);
    assert.match(outside.err, /^ckit leaks: .*plain is not inside a git work tree\n$/);
    assert.match(ckit(['--help']).out, /^ {2}leaks\s+List lines that look like secrets/m);
  });
});
