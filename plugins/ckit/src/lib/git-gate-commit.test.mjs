// Run: node --test src/lib/git-gate-commit.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-gate-commit-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const remote = path.join(base, 'remote.git');
const seed = path.join(base, 'seed');
const work = path.join(base, 'work');
const pub = path.join(base, 'pub');

function git(dir, ...args) {
  const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function identity(dir, email = 'fixture@example.com', name = 'fixture') {
  git(dir, 'config', 'user.email', email);
  git(dir, 'config', 'user.name', name);
}
function clone(dir) {
  git(base, 'clone', '-q', remote, dir);
  identity(dir);
  git(dir, 'checkout', '-q', '-b', 'feat/login');
}

// Every sample is put together at run time: the repository's own check reads this file too.
const KEY = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
const NOREPLY = '12345+fixture@users.noreply.github.com';
const CREDIT = `Co-Authored-By: Claude Fable 5.2 <${['noreply', 'anthropic.com'].join('@')}>`;

// `work` pushes to a remote inside the machine, `pub` to one on a public host. The remote of
// `pub` is only renamed in its config: nothing here goes over the network.
git(base, 'init', '-q', '--bare', '-b', 'main', remote);
git(base, 'init', '-q', '-b', 'main', seed);
identity(seed);
write(seed, 'src/a.ts', 'export const a = 1;\n');
git(seed, 'add', '.');
git(seed, 'commit', '-q', '-m', 'init');
git(seed, 'push', '-q', remote, 'main');
clone(work);
clone(pub);
git(pub, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');

// ckit reads its root, its state and its config once, when its modules load.
process.env.CLAUDE_KIT_ROOT = work;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
delete process.env.CLAUDE_KIT_CONFIG;
delete process.env.CLAUDE_KIT_GIT_POLICY;
const { commitRulesInForce, gitRulesFor } = await import('./git-gate.mjs');
const { evaluateCommand } = await import('./policy.mjs');
const { parseShell } = await import('./shell.mjs');

const ASKED = { requested: true, known: true };
const settings = (policy) => () => ({ policy: { git: 'working-branches', ...policy } });
const gate = (dir, policy = {}, options = {}) =>
  gitRulesFor({
    request: ASKED,
    root: dir,
    config: settings(policy),
    peers: () => [],
    attended: true,
    ...options,
  });
// The call the shell policy hands over for the git command that ends `line`.
function judge(dir, line, policy, options, extra = {}) {
  const argv = parseShell(line).at(-1).argv;
  const call = {
    sub: argv[1].text,
    args: argv.slice(2),
    dirs: [],
    cwds: [dir],
    lost: null,
    unsure: null,
    fed: false,
    env: [],
    ...extra,
  };
  return gate(dir, policy, options)(call);
}
// A whole line as the shell policy reads it; null stands for "ckit says nothing".
const line = (dir, command, policy, options) =>
  evaluateCommand(command, {
    cwd: dir,
    git: 'working-branches',
    gitRules: gate(dir, policy, options),
  });
const ALLOW = { decision: 'allow', reason: '' };

describe('what a commit says', () => {
  test('a subject with a type passes, any other is refused with the form to use', () => {
    assert.deepEqual(judge(work, 'git commit -m "feat(login): remember the user"'), ALLOW);
    const verdict = judge(work, 'git commit -m "session queue: keep the place"');
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /^The subject "session queue: keep the place" does not have/);
    assert.match(verdict.reason, /one of feat, fix, chore, docs, refactor, test, perf, style,/);
  });

  test('a line that credits an agent is refused, however the message is written', () => {
    const rows = [
      `git commit -m "fix: a" -m "${CREDIT}"`,
      `git commit -m "fix: a" --trailer "${CREDIT}"`,
      `git commit -m "fix: a" --trailer "${CREDIT.replace(': ', '=')}"`,
      `git commit -m "$(cat <<'EOF'\nfix: a\n\nWhy it broke.\n\n${CREDIT}\nEOF\n)"`,
      `git add src/a.ts && git commit -m "fix: a\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"`,
    ];
    for (const command of rows) {
      const verdict = line(work, command);
      assert.equal(verdict.decision, 'deny', command);
      assert.match(verdict.reason, /^The message credits an AI agent \("/, command);
    }
    const heredoc = `git commit -m "$(cat <<'EOF'\nfix: a\n\nWhy it broke.\nEOF\n)"`;
    assert.equal(line(work, heredoc).decision, null);
    assert.match(line(work, 'git commit -m "$MSG"').reason, /cannot read the message/);
  });

  test('an agent as the author of the commit is refused like the line', () => {
    const agent = ['noreply', 'anthropic.com'].join('@');
    for (const command of [
      `git commit -m "fix: a" --author="Claude <${agent}>"`,
      'GIT_AUTHOR_NAME="Claude Code" git commit -m "fix: a"',
    ]) {
      const verdict = line(work, command);
      assert.equal(verdict.decision, 'deny', command);
      assert.match(verdict.reason, /^This command makes an AI agent the author or/, command);
    }
    const person = 'git commit -m "fix: a" --author="Claude Dupont <claude.dupont@example.com>"';
    assert.deepEqual(judge(work, person), ALLOW);
  });

  test('both faults of one message come in one refusal', () => {
    const verdict = judge(work, `git commit -m "wip" -m "${CREDIT}"`);
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /^The message credits an AI agent[^\n]*\nThe subject "wip" does/);
  });

  test('a repository with a rule of its own keeps the form to itself', () => {
    write(work, 'commitlint.config.js', 'export default {};\n');
    try {
      assert.deepEqual(judge(work, 'git commit -m "Whatever the linter takes"'), ALLOW);
      assert.equal(judge(work, `git commit -m "x" -m "${CREDIT}"`).decision, 'deny');
      const fixed = { commitMessage: 'conventional' };
      assert.equal(judge(work, 'git commit -m "Whatever"', fixed).decision, 'deny');
      assert.deepEqual(commitRulesInForce(work, { config: settings() }).message, {
        kind: 'own',
        source: 'commitlint.config.js',
      });
    } finally {
      fs.rmSync(path.join(work, 'commitlint.config.js'));
    }
    assert.equal(commitRulesInForce(work, { config: settings() }).message.kind, 'types');
  });

  test('the config of the repository switches a rule off or sets another form', () => {
    assert.deepEqual(judge(work, 'git commit -m "wip"', { commitMessage: 'off' }), ALLOW);
    const open = { agentAttribution: 'allow' };
    assert.deepEqual(judge(work, `git commit -m "fix: a" -m "${CREDIT}"`, open), ALLOW);
    const ticket = {
      commitMessage: { pattern: '^[A-Z]+-\\d+: \\S', example: 'ABC-12: add login' },
    };
    assert.deepEqual(judge(work, 'git commit -m "ABC-12: add login"', ticket), ALLOW);
    assert.match(judge(work, 'git commit -m "fix: a"', ticket).reason, /as in "ABC-12: add login"/);
  });

  test('a merge and a tag are refused for the line as well', () => {
    const merged = judge(work, `git merge --no-ff -m "take it" -m "${CREDIT}" origin/main`);
    assert.equal(merged.decision, 'deny');
    assert.match(merged.reason, /^The message credits an AI agent/);
    assert.deepEqual(judge(work, 'git merge --no-ff -m "take it" origin/main'), ALLOW);
    const tagged = judge(work, `git tag -a v1 -m "first" -m "${CREDIT}"`);
    assert.equal(tagged.decision, 'deny');
    assert.deepEqual(judge(work, 'git tag -a v1 -m "first"'), ALLOW);
  });
});

describe('whose address a commit shows', () => {
  const fine = 'git commit -m "fix: a"';

  test('a repository that goes to a public host takes a noreply address only', () => {
    identity(pub);
    const verdict = judge(pub, fine);
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /remote on github\.com \("origin"\)/);
    assert.match(verdict.reason, /would carry \*\*\*@example\.com \(git's user\.email here\)/);
    assert.match(verdict.reason, /`! git config user\.email <their noreply address>`/);
    assert.doesNotMatch(verdict.reason, /fixture@/);
    assert.equal(
      commitRulesInForce(pub, { config: settings() }).remote.author,
      'fixture@example.com',
    );
    identity(pub, NOREPLY);
    assert.deepEqual(judge(pub, fine), ALLOW);
    assert.equal(commitRulesInForce(pub, { config: settings() }).remote.host, 'github.com');
  });

  test('a repository inside the company keeps its address', () => {
    assert.deepEqual(judge(work, fine), ALLOW);
    assert.equal(commitRulesInForce(work, { config: settings() }).remote, null);
    identity(pub);
    assert.deepEqual(judge(pub, fine, { publicHosts: [] }), ALLOW);
    assert.deepEqual(judge(pub, fine, { publicHosts: ['code.example.org'] }), ALLOW);
  });

  test('an address on the command line is refused, a noreply one is put to the user', () => {
    identity(pub, NOREPLY);
    const own = `GIT_AUTHOR_EMAIL=someone@example.com ${fine}`;
    const refused = line(pub, own);
    assert.equal(refused.decision, 'deny');
    assert.match(refused.reason, /this command sets \*\*\*@example\.com itself/);
    const asked = line(pub, `GIT_COMMITTER_EMAIL=${NOREPLY} ${fine}`);
    assert.equal(asked.decision, 'ask');
    assert.match(asked.reason, /sets the address of the commit itself/);
    const named = line(pub, `git commit --author="Someone <someone@example.com>" -m "fix: a"`);
    assert.equal(named.decision, 'deny');
    // Inside the company the same line is none of ckit's business.
    assert.equal(line(work, own).decision, null);
  });
});

describe('what a commit holds', () => {
  const fine = 'git commit -m "fix: a"';
  const staged = (dir, rel, text) => {
    write(dir, rel, text);
    git(dir, 'add', rel);
  };
  const unstage = (dir, rel) => {
    git(dir, 'rm', '-q', '--cached', '-f', rel);
    fs.rmSync(path.join(dir, rel));
  };

  test('a line that looks like a secret is put to the user, with its place and its kind', () => {
    staged(work, 'src/key.ts', `export const fine = 1;\nexport const id = "${KEY}";\n`);
    try {
      const verdict = judge(work, fine);
      assert.equal(verdict.decision, 'ask');
      const rows = verdict.reason.split('\n');
      assert.match(
        rows[0],
        /^ckit found lines in this commit that look like secrets or private data:$/,
      );
      assert.equal(rows[1], '  src/key.ts:2  AWS access key');
      assert.match(rows[2], /^Approve only if every one of them is meant to be in the repository/);
      assert.doesNotMatch(verdict.reason, new RegExp(KEY));
      // In a turn that did not ask for git, the question says that too.
      const silent = judge(work, fine, {}, { request: { requested: false, known: true } });
      assert.match(silent.reason, /AWS access key[\s\S]*did not ask for a git operation either\.$/);
    } finally {
      unstage(work, 'src/key.ts');
    }
    assert.deepEqual(judge(work, fine), ALLOW);
  });

  test('where nobody can answer, the commit is refused', () => {
    staged(work, 'src/key.ts', `export const id = "${KEY}";\n`);
    try {
      const verdict = judge(work, fine, {}, { attended: false });
      assert.equal(verdict.decision, 'deny');
      assert.match(verdict.reason, /src\/key\.ts:1 {2}AWS access key/);
      assert.match(
        verdict.reason,
        /\nOnly the user can decide this, and this session runs without one/,
      );
      const refused = line(work, fine, { leaks: 'deny' });
      assert.equal(refused.decision, 'deny');
      assert.doesNotMatch(refused.reason, /runs without one/);
      assert.deepEqual(judge(work, fine, { leaks: 'off' }, { attended: false }), ALLOW);
    } finally {
      unstage(work, 'src/key.ts');
    }
  });

  test('a file that usually holds secrets counts by its name', () => {
    staged(work, 'deploy/.env.production', 'PORT=8080\n');
    try {
      const verdict = judge(work, fine);
      assert.equal(verdict.decision, 'ask');
      assert.match(verdict.reason, /\n {2}deploy\/\.env\.production {2}env file\n/);
    } finally {
      unstage(work, 'deploy/.env.production');
    }
  });

  test('git commit --all and a commit of named files are read from the working tree', () => {
    write(work, 'src/a.ts', `export const a = 1;\nexport const id = "${KEY}";\n`);
    try {
      assert.deepEqual(judge(work, fine), ALLOW);
      assert.match(
        judge(work, 'git commit -a -m "fix: a"').reason,
        /src\/a\.ts:2 {2}AWS access key/,
      );
      const named = judge(work, 'git commit -m "fix: a" -- src/a.ts');
      assert.match(named.reason, /src\/a\.ts:2 {2}AWS access key/);
    } finally {
      write(work, 'src/a.ts', 'export const a = 1;\n');
    }
  });

  test('personal data counts only where the repository goes to a public host', () => {
    identity(pub, NOREPLY);
    const address = ['jane.doe', 'corp-mail.org'].join('@');
    const text = `contact: ${address}\nhost: acme-internal\n`;
    staged(pub, 'docs/who.md', text);
    staged(work, 'docs/who.md', text);
    try {
      const words = { privateWords: ['Acme'] };
      const verdict = judge(pub, fine, words);
      assert.equal(verdict.decision, 'ask');
      assert.match(
        verdict.reason,
        /\(the repository goes to github\.com, where personal data counts too\):/,
      );
      assert.match(verdict.reason, /\n {2}docs\/who\.md:1 {2}e-mail address\n/);
      assert.match(
        verdict.reason,
        /\n {2}docs\/who\.md:2 {2}private word \(policy\.privateWords\)\n/,
      );
      assert.deepEqual(judge(work, fine, words), ALLOW);
    } finally {
      unstage(pub, 'docs/who.md');
      unstage(work, 'docs/who.md');
    }
  });
});

describe('what a push would publish', () => {
  const commit = (dir, rel, text, ...config) => {
    write(dir, rel, text);
    git(dir, 'add', rel);
    git(dir, ...config, 'commit', '-q', '-m', `add ${rel}`);
    return git(dir, 'rev-parse', '--short=7', 'HEAD');
  };

  test('a commit the remote does not hold yet is read, and a finding is put to the user', () => {
    assert.equal(judge(work, 'git push -u origin HEAD').decision, 'allow');
    const sha = commit(work, 'src/key.ts', `export const id = "${KEY}";\n`);
    for (const command of [
      'git push -u origin HEAD',
      'git push origin feat/login',
      'git push origin HEAD:feat/other',
    ]) {
      const verdict = judge(work, command);
      assert.equal(verdict.decision, 'ask', command);
      const rows = verdict.reason.split('\n');
      assert.match(
        rows[0],
        /^git push would publish lines that look like secrets or private data, in commits that "origin" does not hold yet:$/,
      );
      assert.equal(rows[1], `  ${sha} (fixture)  src/key.ts:1  AWS access key`);
      assert.match(rows[2], /stays in the history even when a later commit removes it/);
    }
    const headless = judge(work, 'git push -u origin HEAD', {}, { attended: false });
    assert.equal(headless.decision, 'deny');
    assert.match(headless.reason, /this session runs without one/);
    assert.equal(judge(work, 'git push -u origin HEAD', { leaks: 'off' }).decision, 'allow');
    assert.equal(judge(work, 'git push -u origin HEAD', { leaks: 'deny' }).decision, 'deny');
  });

  test('a later commit that removes the line does not take it out of what is published', () => {
    git(work, 'rm', '-q', 'src/key.ts');
    git(work, 'commit', '-q', '-m', 'remove the key');
    const verdict = judge(work, 'git push -u origin HEAD');
    assert.equal(verdict.decision, 'ask');
    assert.match(verdict.reason, /src\/key\.ts:1 {2}AWS access key/);
  });

  test('once the remote holds the commits, nothing is asked again', () => {
    git(work, 'push', '-q', '-u', 'origin', 'HEAD');
    assert.equal(judge(work, 'git push').decision, 'allow');
    assert.equal(judge(work, 'git push origin HEAD').decision, 'allow');
  });

  test('a tag is read like a branch', () => {
    git(work, 'checkout', '-q', '--detach');
    const sha = commit(work, 'src/tagged.ts', `export const id = "${KEY}";\n`);
    git(work, 'tag', 'v9');
    git(work, 'checkout', '-q', 'feat/login');
    for (const command of ['git push origin tag v9', 'git push origin v9', 'git push --tags']) {
      const verdict = judge(work, command);
      assert.equal(verdict.decision, 'ask', command);
      assert.match(
        verdict.reason,
        new RegExp(`${sha} \\(fixture\\) {2}src/tagged\\.ts:1`),
        command,
      );
    }
    assert.equal(judge(work, 'git push origin tag "$TAG"').decision, 'deny');
    git(work, 'tag', '-d', 'v9');
  });

  test('on a public host a commit with the own address is refused', () => {
    identity(pub);
    const sha = commit(pub, 'src/b.ts', 'export const b = 1;\n');
    const verdict = judge(pub, 'git push -u origin HEAD');
    assert.equal(verdict.decision, 'deny');
    assert.match(
      verdict.reason,
      new RegExp(
        `^git push would publish 1 commit on github\\.com that show your own address \\*\\*\\*@example\\.com to everyone: ${sha}\\.`,
      ),
    );
    assert.match(verdict.reason, /--reset-author/);
    // The same push to a remote inside the company is nobody's concern.
    assert.equal(judge(pub, 'git push -u origin HEAD', { publicHosts: [] }).decision, 'allow');
  });

  test('a commit of someone else is put to the user and never refused for the address', () => {
    identity(pub, NOREPLY);
    git(pub, 'commit', '-q', '--amend', '--reset-author', '--no-edit');
    assert.equal(judge(pub, 'git push -u origin HEAD').decision, 'allow');
    const other = ['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com'];
    const sha = commit(pub, 'src/c.ts', 'export const c = 1;\n', ...other);
    const verdict = judge(pub, 'git push -u origin HEAD');
    assert.equal(verdict.decision, 'ask');
    assert.match(
      verdict.reason,
      new RegExp(
        `^git push would publish 1 commit on github\\.com whose author or committer address is no noreply address: ${sha} \\(Sam\\)\\.`,
      ),
    );
    const headless = judge(pub, 'git push -u origin HEAD', {}, { attended: false });
    assert.equal(headless.decision, 'deny');
  });

  test('a push that only asks for another reason keeps that reason beside the list', () => {
    const sha = commit(pub, 'src/key.ts', `export const id = "${KEY}";\n`);
    const verdict = judge(pub, 'git push --force-with-lease origin HEAD');
    assert.equal(verdict.decision, 'ask');
    const rows = verdict.reason.split('\n');
    assert.match(rows[0], /^git push --force-with-lease can overwrite commits on the remote\.$/);
    assert.match(
      verdict.reason,
      new RegExp(`\\n {2}${sha} \\(fixture\\) {2}src/key\\.ts:1 {2}AWS access key\\n`),
    );
    // A push that is refused for its branch does not read a single commit.
    const refused = judge(pub, 'git push origin HEAD:main');
    assert.equal(refused.decision, 'deny');
    assert.match(refused.reason, /protected branch "main"/);
  });
});
