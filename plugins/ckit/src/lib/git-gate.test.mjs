// Run: node --test src/lib/git-gate.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-git-gate-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const remote = path.join(base, 'remote.git');
const seed = path.join(base, 'seed');
const app = path.join(base, 'app');
const trunk = path.join(base, 'trunk');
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

// A remote whose default branch is `main`; `app` is a clone on a working branch, `trunk` a clone
// that stayed on `main`, `plain` no repository at all.
git(base, 'init', '-q', '--bare', '-b', 'main', remote);
git(base, 'init', '-q', '-b', 'main', seed);
identity(seed);
write(seed, 'src/a.ts', 'export const a = 1;\n');
write(seed, 'web/b.ts', 'export const b = 1;\n');
git(seed, 'add', '.');
git(seed, 'commit', '-q', '-m', 'init');
git(seed, 'branch', 'feat/login');
git(seed, 'push', '-q', remote, 'main', 'feat/login');
git(base, 'clone', '-q', remote, app);
identity(app);
git(app, 'checkout', '-q', '-b', 'feat/login', 'origin/feat/login');
git(base, 'clone', '-q', remote, trunk);
identity(trunk);
fs.mkdirSync(plain);

// ckit reads its root, its state and its config once, when its modules load.
process.env.CLAUDE_KIT_ROOT = app;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
delete process.env.CLAUDE_KIT_CONFIG;
delete process.env.CLAUDE_KIT_GIT_POLICY;
const { writeJson } = await import('./config.mjs');
const { gitFacts } = await import('./git-facts.mjs');
const { gitRulesFor, protectedInForce, remotesWithoutDefault } = await import('./git-gate.mjs');
const { evaluateCommand } = await import('./policy.mjs');
const { projectConfigFile } = await import('./root.mjs');
const { parseShell } = await import('./shell.mjs');

const WORKING = { policy: { git: 'working-branches' } };
const ASKED = { requested: true, known: true };
const SILENT = { requested: false, known: true };

// The call the shell policy hands over for the git command that ends `line`.
function call(line, extra = {}) {
  const argv = parseShell(line).at(-1).argv;
  return {
    sub: argv[1].text,
    args: argv.slice(2),
    dirs: [],
    cwds: [app],
    lost: null,
    unsure: null,
    fed: false,
    env: [],
    ...extra,
  };
}
const gate = (options = {}) =>
  gitRulesFor({ request: ASKED, root: app, config: () => WORKING, peers: () => [], ...options });
const judge = (line, extra, options) => gate(options)(call(line, extra));

describe('whether the user asked', () => {
  test('a plain write is silent in a turn that asked for git', () => {
    assert.deepEqual(judge('git add src/a.ts'), { decision: 'allow', reason: '' });
    assert.equal(judge('git commit -m "fix: login"').decision, 'allow');
  });

  test('the same write asks in a turn that did not', () => {
    const verdict = judge('git add src/a.ts', {}, { request: SILENT });
    assert.equal(verdict.decision, 'ask');
    assert.match(verdict.reason, /did not ask for a git operation, so git add needs their yes/);
  });

  test('a session whose prompt hook is not loaded is told how to load it', () => {
    const verdict = judge('git add src/a.ts', {}, { request: { requested: false, known: false } });
    assert.equal(verdict.decision, 'ask');
    assert.match(verdict.reason, /reload-plugins/);
  });

  test('a risky write asks even when the user asked for git', () => {
    const asked = judge('git push --force');
    assert.equal(asked.decision, 'ask');
    assert.doesNotMatch(asked.reason, /did not ask/);
    const unasked = judge('git push --force', {}, { request: SILENT });
    assert.equal(unasked.decision, 'ask');
    assert.match(unasked.reason, /did not ask for a git operation either/);
  });

  test('a dry run needs nobody', () => {
    assert.equal(judge('git add -n .', {}, { request: SILENT }).decision, 'allow');
  });
});

describe('protected branches', () => {
  test('a push to the default branch of the remote is refused with the list in force', () => {
    const verdict = judge('git push origin HEAD:main');
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /protected branch "main"/);
    assert.match(verdict.reason, /Protected in this repository: main, master, develop/);
    assert.match(verdict.reason, /they run it themselves/);
  });

  test("the list is the target repository's: its entries, its integration branch", () => {
    const config = (top) => {
      assert.equal(top, app);
      return {
        ...WORKING,
        map: { integrationBranch: 'next' },
        policy: { ...WORKING.policy, protectedBranches: ['hotfix/*', '!main'] },
      };
    };
    assert.equal(judge('git push origin HEAD:hotfix/1', {}, { config }).decision, 'deny');
    assert.match(judge('git push origin HEAD:next', {}, { config }).reason, /hotfix\/\*/);
    assert.equal(judge('git push origin HEAD:main', {}, { config }).decision, 'allow');
  });

  test('a commit on a protected branch is refused, on a working branch it runs', () => {
    assert.equal(judge('git commit -m "fix: x"', { cwds: [trunk] }).decision, 'deny');
    assert.equal(judge('git commit -m "fix: x"', { cwds: [app] }).decision, 'allow');
  });
});

describe('who runs the command and how', () => {
  test('a subagent may not write', () => {
    const verdict = judge('git add src/a.ts', {}, { agent: true });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /subagent/);
  });

  test('an uncertain repository is refused', () => {
    const verdict = judge('git commit -m "fix: x"', { unsure: 'option --git-dir' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /which repository.*option --git-dir/);
  });

  test('a variable that moves the repository, the settings or the program is refused', () => {
    for (const name of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_CONFIG_COUNT',
      'GIT_SSH_COMMAND',
      'HOME',
      'XDG_CONFIG_HOME',
      'PATH',
      'git_dir',
    ]) {
      const verdict = judge('git commit -m "fix: x"', {
        env: [{ name, value: '/tmp/x', dynamic: false }],
      });
      assert.equal(verdict.decision, 'deny', name);
      assert.match(verdict.reason, new RegExp(`with ${name} set`));
    }
  });

  test('a variable that only sets the author, the editor or the output is fine', () => {
    const fine = [
      { name: 'GIT_EDITOR', value: 'true', dynamic: false },
      { name: 'GIT_MERGE_AUTOEDIT', value: 'no', dynamic: false },
      { name: 'GIT_TERMINAL_PROMPT', value: '0', dynamic: false },
      { name: 'GIT_PAGER', value: 'cat', dynamic: false },
      { name: 'GIT_OPTIONAL_LOCKS', value: '0', dynamic: false },
      { name: 'GIT_AUTHOR_DATE', value: '$(date -R)', dynamic: true },
      { name: 'GIT_COMMITTER_NAME', value: 'Someone', dynamic: false },
      { name: 'GIT_TRACE', value: '1', dynamic: false },
    ];
    assert.equal(judge('git commit -m "fix: x"', { env: fine }).decision, 'allow');
  });

  test('an allowed variable with another value is refused', () => {
    for (const entry of [
      { name: 'GIT_EDITOR', value: 'vim', dynamic: false },
      { name: 'GIT_EDITOR', value: '$EDITOR', dynamic: true },
      { name: 'GIT_PAGER', value: 'sh -c id', dynamic: false },
      { name: 'GIT_TRACE', value: '/tmp/trace.log', dynamic: false },
    ])
      assert.equal(judge('git commit -m "fix: x"', { env: [entry] }).decision, 'deny', entry.value);
  });

  test('a directory ckit lost track of is refused unless -C names an absolute one', () => {
    const lost = { lost: 'cd "$DIR"' };
    const verdict = judge('git add .', lost);
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /which directory.*cd "\$DIR"/);
    assert.equal(judge('git add .', { ...lost, dirs: ['web'] }).decision, 'deny');
    assert.equal(judge('git add .', { ...lost, dirs: [app] }).decision, 'allow');
    assert.equal(
      judge('git commit -m "fix: x"', { ...lost, cwds: [app], dirs: [trunk] }).decision,
      'deny',
    );
  });

  test('arguments from xargs or find: add asks, anything else is refused', () => {
    const fed = { fed: true };
    const add = judge('git add', fed);
    assert.equal(add.decision, 'ask');
    assert.match(add.reason, /come from xargs or find/);
    assert.equal(judge('git add -f', fed).decision, 'ask');
    const push = judge('git push origin', fed);
    assert.equal(push.decision, 'deny');
    assert.match(push.reason, /gets arguments from xargs or find/);
  });
});

describe('several git commands on one line', () => {
  test('a write after a branch switch is refused, the switch itself is not', () => {
    const line = gate();
    assert.equal(line(call('git switch -c feat/next')).decision, 'allow');
    const verdict = line(call('git commit -m "fix: x"'));
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /switches or creates a branch.*command of its own/);
  });

  test('a write after an upstream change is refused', () => {
    const line = gate();
    assert.equal(line(call('git push -u origin HEAD')).decision, 'allow');
    assert.match(line(call('git push')).reason, /changes a branch's upstream/);
  });

  test('a switch that asks still counts, a refused command does not', () => {
    const asking = gate({ request: SILENT });
    assert.equal(asking(call('git switch -c feat/next')).decision, 'ask');
    assert.equal(asking(call('git add .')).decision, 'deny');
    const refused = gate();
    assert.equal(refused(call('git switch -c main')).decision, 'deny');
    assert.equal(refused(call('git add .')).decision, 'allow');
  });

  test('add, commit and push on one line are each judged by the state before the line', () => {
    const line = gate();
    for (const step of ['git add src/a.ts', 'git commit -m "fix: x"', 'git push -u origin HEAD'])
      assert.equal(line(call(step)).decision, 'allow', step);
  });
});

describe('where the command runs', () => {
  test('-C values add up from the directory of the command', () => {
    assert.equal(
      judge('git commit -m "fix: x"', { cwds: [base], dirs: ['app', 'src'] }).decision,
      'allow',
    );
    assert.equal(
      judge('git commit -m "fix: x"', { cwds: [app], dirs: ['web', '../../trunk'] }).decision,
      'deny',
    );
  });

  test('a directory that does not exist is refused', () => {
    const verdict = judge('git init', { cwds: [path.join(base, 'not-yet')] });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /does not exist/);
  });

  test('outside a repository git refuses by itself, so ckit says nothing', () => {
    assert.equal(judge('git add .', { cwds: [plain] }, { request: SILENT }).decision, 'allow');
  });

  test('init and clone are judged outside a repository as well', () => {
    assert.equal(judge('git init', { cwds: [plain] }, { request: SILENT }).decision, 'ask');
    assert.equal(judge('git init', { cwds: [plain] }).decision, 'allow');
    assert.equal(
      judge('git clone --template=/tmp/t ../remote.git', { cwds: [plain] }).decision,
      'deny',
    );
  });

  test('every directory the line may run in is judged, and the refusal names its own', () => {
    const verdict = judge('git commit -m "fix: x"', { cwds: [app, trunk] });
    assert.equal(verdict.decision, 'deny');
    assert.ok(verdict.reason.startsWith(`In ${trunk}: `), verdict.reason);
    assert.equal(judge('git commit -m "fix: x"', { cwds: [app, plain] }).decision, 'allow');
  });

  test('more directories than ckit will look at is refused', () => {
    const cwds = ['a', 'b', 'c', 'd', 'e'].map((name) => path.join(base, name));
    assert.match(judge('git add .', { cwds }).reason, /5 different directories/);
  });

  test("the target repository's own mode decides", () => {
    const pinned = (top) => (top === trunk ? { policy: { git: 'readonly' } } : WORKING);
    const verdict = judge('git add .', { cwds: [trunk] }, { config: pinned });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, new RegExp(`read-only for Claude in ${trunk}`));
    const open = (top) => (top === trunk ? { policy: { git: 'allow' } } : WORKING);
    assert.equal(
      judge('git commit -m "fix: x"', { cwds: [trunk] }, { config: open }).decision,
      'allow',
    );
    const typo = () => ({ policy: { git: 'working-branch' } });
    assert.equal(judge('git add .', {}, { config: typo }).decision, 'deny');
  });

  test('a repository that does not answer is refused', () => {
    const silent = (dir, options) =>
      gitFacts(dir, { ...options, read: () => ({ status: null, out: '' }) });
    const verdict = judge('git add .', {}, { facts: silent });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /did not answer in time/);
  });
});

describe('files of other sessions', () => {
  const peers = () => [
    { name: 'a1b2c3d4', files: ['web/b.ts', 'src/a.ts'], foreign: ['web/b.ts'] },
  ];

  test('a sweep that takes them in asks and names them', () => {
    write(app, 'web/b.ts', 'export const b = 2;\n');
    write(app, 'src/a.ts', 'export const a = 2;\n');
    try {
      const sweep = judge('git add .', {}, { peers, sessionId: 'session-one' });
      assert.equal(sweep.decision, 'ask');
      assert.match(sweep.reason, /another active session is working on: web\/b\.ts/);
      const own = judge('git add src/a.ts', {}, { peers, sessionId: 'session-one' });
      assert.equal(own.decision, 'allow');
      const inside = judge(
        'git add .',
        { cwds: [path.join(app, 'web')] },
        { peers, sessionId: 'session-one' },
      );
      assert.equal(inside.decision, 'ask');
      const beside = judge(
        'git add .',
        { cwds: [path.join(app, 'src')] },
        { peers, sessionId: 'session-one' },
      );
      assert.equal(beside.decision, 'allow');
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
  });

  test('a session without an id has no peers to read', () => {
    write(app, 'web/b.ts', 'export const b = 3;\n');
    try {
      assert.equal(judge('git add .', {}, { peers }).decision, 'allow');
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
  });

  test('paths recorded from a folder above the repository are moved onto it', () => {
    const above = () => [
      {
        name: 'e5f6a7b8',
        files: ['app/web/b.ts', 'trunk/src/a.ts'],
        foreign: ['app/web/b.ts', 'trunk/src/a.ts'],
      },
    ];
    write(app, 'web/b.ts', 'export const b = 4;\n');
    try {
      const options = { peers: above, sessionId: 'session-one', root: base };
      assert.match(judge('git add .', {}, options).reason, /working on: web\/b\.ts\./);
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
  });

  test('paths recorded from a package below the top level are moved onto it too', () => {
    const inside = () => [{ name: 'e5f6a7b8', files: ['b.ts'], foreign: ['b.ts'] }];
    write(app, 'web/b.ts', 'export const b = 5;\n');
    try {
      const options = { peers: inside, sessionId: 'session-one', root: path.join(app, 'web') };
      assert.match(judge('git add .', {}, options).reason, /working on: web\/b\.ts\./);
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
  });

  test('another repository has no session files of this one', () => {
    write(trunk, 'web/b.ts', 'export const b = 6;\n');
    try {
      const options = { peers, sessionId: 'session-one', root: app };
      assert.equal(judge('git add .', { cwds: [trunk] }, options).decision, 'allow');
    } finally {
      git(trunk, 'checkout', '-q', '--', '.');
    }
  });

  test('a switch asks while another session has uncommitted work', () => {
    write(app, 'web/b.ts', 'export const b = 7;\n');
    try {
      const options = { peers, sessionId: 'session-one' };
      const verdict = judge('git switch -c feat/next', {}, options);
      assert.equal(verdict.decision, 'ask');
      assert.match(verdict.reason, /uncommitted work of another session.*a1b2c3d4/);
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
    assert.equal(
      judge('git switch -c feat/next', {}, { peers, sessionId: 'session-one' }).decision,
      'allow',
    );
  });
});

describe('files that two sessions changed', () => {
  const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';
  const mixed =
    (staged, rel = 'src/a.ts') =>
    () => ({
      mixed: [{ rel, others: [OTHER], staged }],
      staged: null,
    });

  test('the whole file asks; a commit of the index passes once it holds this session alone', () => {
    write(app, 'src/a.ts', 'export const a = 8;\n');
    try {
      const options = { sessionId: 'session-one', shares: mixed(false) };
      const whole = judge('git add src/a.ts', {}, options);
      assert.equal(whole.decision, 'ask');
      assert.match(
        whole.reason,
        /^git add would take in src\/a\.ts as a whole, with the uncommitted changes that session bbbbbbbb made there beside this session's own\. `ckit stage` stages only this session's part; then commit with `git commit -m "…"` and no file names\.$/,
      );
      assert.equal(judge('git add web/b.ts', {}, options).decision, 'allow');
      git(app, 'add', 'src/a.ts');
      assert.equal(judge('git commit -m "fix: x"', {}, options).decision, 'ask');
      const mine = { ...options, shares: mixed(true) };
      assert.equal(judge('git commit -m "fix: x"', {}, mine).decision, 'allow');
      assert.equal(judge('git commit -m "fix: x" -- src/a.ts', {}, mine).decision, 'ask');
      // Without a session there is nobody whose part it could be.
      assert.equal(judge('git add src/a.ts', {}, { shares: mixed(false) }).decision, 'allow');
    } finally {
      git(app, 'reset', '-q', '--hard');
    }
  });

  test('the files are moved onto the repository as those of other sessions are', () => {
    write(app, 'web/b.ts', 'export const b = 8;\n');
    try {
      const below = { sessionId: 'session-one', root: path.join(app, 'web') };
      const inside = judge('git add .', {}, { ...below, shares: mixed(false, 'b.ts') });
      assert.match(inside.reason, /would take in web\/b\.ts as a whole/);
      const above = { sessionId: 'session-one', root: base };
      const outside = judge('git add .', {}, { ...above, shares: mixed(false, 'app/web/b.ts') });
      assert.match(outside.reason, /would take in web\/b\.ts as a whole/);
      const elsewhere = { ...above, shares: mixed(false, 'trunk/web/b.ts') };
      assert.equal(judge('git add .', {}, elsewhere).decision, 'allow');
    } finally {
      git(app, 'checkout', '-q', '--', '.');
    }
  });

  test('what another session staged for itself is not committed along', () => {
    const shares = () => ({ mixed: [], staged: { by: OTHER, files: ['web/b.ts'] } });
    write(app, 'web/b.ts', 'export const b = 9;\n');
    write(app, 'src/a.ts', 'export const a = 9;\n');
    git(app, 'add', 'web/b.ts', 'src/a.ts');
    try {
      const verdict = judge('git commit -m "fix: x"', {}, { sessionId: 'session-one', shares });
      assert.equal(verdict.decision, 'ask');
      assert.match(
        verdict.reason,
        /^git commit would take in what session bbbbbbbb staged with `ckit stage` and has not committed yet: web\/b\.ts\. Let that session commit first, then run `ckit stage` again\.$/,
      );
      const named = judge(
        'git commit -m "fix: x" -- src/a.ts',
        {},
        { sessionId: 'session-one', shares },
      );
      assert.equal(named.decision, 'allow');
    } finally {
      git(app, 'reset', '-q', '--hard');
    }
  });
});

describe('the protected names in force', () => {
  test('a clone protects the built-in names and what its config adds', () => {
    const found = protectedInForce(app, {
      config: () => ({
        ...WORKING,
        policy: { ...WORKING.policy, protectedBranches: ['hotfix/*'] },
      }),
    });
    assert.equal(found.repository, true);
    assert.equal(found.mode, 'working-branches');
    assert.deepEqual(found.remotes, ['origin']);
    assert.deepEqual(found.remoteDefaults, ['main']);
    assert.ok(found.patterns.includes('main') && found.patterns.includes('hotfix/*'));
  });

  test('a directory that is no repository still gets the built-in names', () => {
    const found = protectedInForce(plain, { config: () => WORKING });
    assert.equal(found.repository, false);
    assert.deepEqual(found.remotes, []);
    assert.ok(found.patterns.includes('master'));
  });

  test('a remote that was only added has no default branch on record, a cloned one has', () => {
    const added = path.join(base, 'added');
    git(base, 'init', '-q', '-b', 'main', added);
    // No fetch here: git 2.48 and later record the remote's default branch when they fetch.
    git(added, 'remote', 'add', 'upstream', remote);
    assert.deepEqual(remotesWithoutDefault(added), ['upstream']);
    assert.deepEqual(protectedInForce(added, { config: () => WORKING }).remoteDefaults, []);
    assert.deepEqual(remotesWithoutDefault(app), []);
    assert.deepEqual(remotesWithoutDefault(plain), []);
  });
});

describe('a whole command line, read by the shell policy', () => {
  const aliases = (name) => ({ g: 'git', gp: 'git push' })[name];
  // Null stands for "ckit says nothing": the command goes on to Claude Code's own permissions.
  function line(command, { cwd = app, ...options } = {}) {
    const gitRules = gate(options);
    return evaluateCommand(command, { cwd, git: 'working-branches', gitRules, aliases });
  }
  const decisions = (rows, options) =>
    rows.map((command) => [command, line(command, options).decision]);
  const all = (rows, decision) => rows.map((command) => [command, decision]);

  test('ordinary work on a working branch passes in a turn that asked for git', () => {
    const rows = [
      'git add src/a.ts',
      'git add -A && git commit -m "fix: login"',
      "git commit -m \"$(cat <<'EOF'\nfix: doesn't crash\nEOF\n)\" -- src/a.ts",
      'git push',
      'git push -u origin HEAD',
      'git push origin feat/login',
      'git pull --rebase',
      'git fetch origin main:main',
      'git -C web -C ../src add .',
      'cd web && git add . && git commit -m "fix: x"',
      'GIT_EDITOR=true git merge --continue',
      'GIT_AUTHOR_DATE="$(date -R)" git commit -m "fix: x"',
      'g add src/a.ts',
    ];
    assert.deepEqual(decisions(rows), all(rows, null));
  });

  test('the same lines ask in a turn that did not, and say that a prompt is needed', () => {
    const verdict = line('git add src/a.ts', { request: SILENT });
    assert.equal(verdict.decision, 'ask');
    assert.equal(verdict.consent, true);
    assert.equal(line('git status && git diff', { request: SILENT }).decision, null);
  });

  test('a protected branch is refused however the line names it', () => {
    const rows = [
      'git push origin HEAD:main',
      'git push origin feat/login:main',
      'git push origin :main',
      'gp origin HEAD:main',
      'g push origin HEAD:refs/heads/main',
      'git branch -f main HEAD',
      'git switch -c release/1.0',
      'cd ../trunk && git commit -m "fix: x"',
      'git -C ../trunk commit -m "fix: x"',
      'git -C ../trunk merge feat/login',
    ];
    assert.deepEqual(decisions(rows), all(rows, 'deny'));
  });

  test('a line that may run git in two directories is judged in both', () => {
    const verdict = line('(cd ../trunk && git status); git commit -m "fix: x"');
    assert.equal(verdict.decision, 'deny');
    assert.ok(verdict.reason.startsWith(`In ${trunk}: `), verdict.reason);
    assert.equal(line('cd ../app && git commit -m "fix: x"', { cwd: trunk }).decision, null);
    assert.equal(line('cd ../app; git commit -m "fix: x"', { cwd: trunk }).decision, 'deny');
    assert.equal(line('cd ../app\ngit commit -m "fix: x"', { cwd: trunk }).decision, 'deny');
  });

  test('what hides the repository, the settings or the arguments is refused', () => {
    const rows = [
      'GIT_DIR=../trunk/.git git commit -m "fix: x"',
      'export GIT_WORK_TREE=/tmp/elsewhere; git add .',
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp git commit -m "fix: x"',
      'HOME=/tmp/home git commit -m "fix: x"',
      'git -C "$REPO" commit -m "fix: x"',
      'git --git-dir=../trunk/.git commit -m "fix: x"',
      'cd "$REPO" && git commit -m "fix: x"',
      'sudo git add .',
      'printf "origin main" | xargs git push',
      'git push origin "$BRANCH"',
      'git push origin {main,feat/login}',
      'git commit --am -m "fix: x"',
    ];
    assert.deepEqual(decisions(rows), all(rows, 'deny'));
  });

  test('a git write after a step that moves the branch is refused', () => {
    const rows = [
      'git switch main; git commit -m "fix: x"',
      'git switch -c feat/next && git add . && git commit -m "fix: x"',
      'git checkout -b feat/next && git push -u origin HEAD',
      'git branch -u origin/main && git push',
      'git push -u origin HEAD && git push',
    ];
    for (const command of rows) {
      const verdict = line(command);
      assert.equal(verdict.decision, 'deny', command);
      assert.match(verdict.reason, /command of its own, then this one/, command);
    }
    assert.equal(line('git switch -c feat/next').decision, null);
    assert.equal(line('git switch -c feat/next && git status').decision, null);
  });

  test('git commands the rules do not know are refused, inside a repository and outside', () => {
    const rows = ['git config user.name x', 'git remote add up ../remote.git', 'git gc', 'git ci'];
    assert.deepEqual(decisions(rows), all(rows, 'deny'));
    const outside = ['git config --global user.name x', 'git frotz'];
    assert.deepEqual(decisions(outside, { cwd: plain }), all(outside, 'deny'));
    assert.match(line('git gc').reason, /not among the git commands that Claude may run here/);
  });

  test('a session that starts above its repositories gets the rules of each', () => {
    const above = { cwd: base, root: base };
    assert.equal(line('cd app && git commit -m "fix: x"', above).decision, null);
    assert.equal(line('git -C app commit -m "fix: x"', above).decision, null);
    assert.equal(line('git -C trunk commit -m "fix: x"', above).decision, 'deny');
    assert.equal(line('git add .', above).decision, null);
    assert.equal(line('git init', { ...above, request: SILENT }).decision, 'ask');
  });

  test('a subagent may read and nothing more', () => {
    assert.equal(line('git status', { agent: true }).decision, null);
    assert.equal(line('git add src/a.ts', { agent: true }).decision, 'deny');
    assert.equal(line('git fetch', { agent: true }).decision, 'deny');
  });

  test("each repository's own config file decides its mode and its protected names", () => {
    const working = { policy: { git: 'working-branches', protectedBranches: ['hotfix/*'] } };
    writeJson(projectConfigFile(app), working);
    writeJson(projectConfigFile(trunk), { policy: { git: 'allow' } });
    const real = { config: undefined };
    try {
      assert.equal(line('git commit -m "fix: x"', real).decision, null);
      assert.match(line('git push origin HEAD:hotfix/1', real).reason, /hotfix\/\*/);
      assert.equal(line('git -C ../trunk commit -m "fix: x"', real).decision, null);
      writeJson(projectConfigFile(trunk), { policy: { git: 'readonly' } });
      assert.match(line('git -C ../trunk add .', real).reason, /read-only for Claude in/);
    } finally {
      fs.rmSync(path.dirname(projectConfigFile(app)), { recursive: true, force: true });
    }
  });
});
