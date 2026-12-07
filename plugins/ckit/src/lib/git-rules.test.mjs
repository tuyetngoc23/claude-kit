// Run: node --test src/lib/git-rules.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isProtected, protectedBranches } from './git-branches.mjs';
import { judgeGitWrite } from './git-rules.mjs';
import { parseShell } from './shell.mjs';

const TOP = '/work/app';
const BRANCHES = {
  'feat/login': { upstream: 'origin/feat/login' },
  'feat/other': {},
  'fix/typo': {},
  main: { upstream: 'origin/main' },
};

// A repository as git-facts.mjs would describe it: on `feat/login`, one remote, nothing in progress.
function repo(given = {}) {
  const state = {
    head: 'feat/login',
    headKnown: true,
    branches: {},
    remotes: ['origin'],
    remoteDefaults: ['main'],
    config: {},
    tags: [],
    tracking: ['origin/main', 'origin/feat/login', 'origin/staging'],
    files: [],
    operation: {},
    pushed: false,
    unborn: false,
    status: [],
    staged: [],
    top: TOP,
    gitDir: `${TOP}/.git`,
    timedOut: false,
    ...given,
  };
  const branches = { ...BRANCHES, ...state.branches };
  if (state.head && !branches[state.head]) branches[state.head] = {};
  return {
    timedOut: state.timedOut,
    location: () => ({ exists: true, top: state.top, gitDir: state.gitDir }),
    head: () => ({
      ref: state.head && `refs/heads/${state.head}`,
      branch: state.head,
      detached: state.head === null,
      known: state.headKnown,
    }),
    unborn: () => state.unborn,
    branch: (name) => {
      const entry = branches[name];
      if (!entry)
        return { exists: false, upstream: '', upstreamRemote: '', upstreamRef: '', worktree: '' };
      const [remote, ...rest] = (entry.upstream ?? '').split('/');
      return {
        exists: true,
        upstream: entry.upstream ? `refs/remotes/${entry.upstream}` : '',
        upstreamRemote: entry.upstream ? remote : '',
        upstreamRef: entry.upstream ? `refs/heads/${rest.join('/')}` : '',
        worktree: entry.worktree ?? (name === state.head ? state.top : ''),
      };
    },
    config: () =>
      new Map(Object.entries(state.config).map(([key, value]) => [key, [value].flat()])),
    remotes: () => state.remotes,
    remoteDefaults: () => state.remoteDefaults,
    kind: (name) => ({
      branch: Object.hasOwn(branches, name),
      tag: state.tags.includes(name),
      remote: state.tracking.includes(name),
    }),
    isCommit: (rev) =>
      Object.hasOwn(branches, rev) ||
      state.tags.includes(rev) ||
      state.tracking.includes(rev) ||
      /^(HEAD|@)([~^]\d*)*$/.test(rev) ||
      /^[0-9a-f]{7,40}$/.test(rev),
    pushed: () => state.pushed,
    operation: () => ({
      rebase: false,
      rebaseBranch: null,
      merge: false,
      pick: false,
      revert: false,
      ...state.operation,
    }),
    status: (pathspecs, untracked = 'all') =>
      state.status && state.status.filter((entry) => untracked !== 'no' || entry.code !== '??'),
    changedNames: () => state.staged,
    exists: (file) => file === '.' || state.files.includes(file),
  };
}

// The verdict for a command line. A command inside `$(…)` is read first, so the line is the last.
function judge(line, { foreign = [], others = [], prefix = '', protect = [], ...given } = {}) {
  const { mixed = [], othersStage = null } = given;
  const [, sub, ...args] = parseShell(line).at(-1).argv;
  const facts = repo(given);
  const patterns = protectedBranches({ remoteDefaults: facts.remoteDefaults(), entries: protect });
  return judgeGitWrite(
    { sub: sub.text, args },
    {
      facts,
      isProtected: (name) => isProtected(name, patterns),
      foreign: () => foreign,
      others: () => others,
      mixed: () => mixed,
      othersStage: () => othersStage,
      prefix,
    },
  );
}

// Rows of: command line, expected tier, facts that differ from the default, text in the reason.
function cases(title, rows) {
  describe(title, () => {
    for (const [line, tier, given = {}, reason] of rows) {
      const facts = Object.keys(given).length ? ` ${JSON.stringify(given)}` : '';
      test(`${tier}: ${line}${facts}`, () => {
        const verdict = judge(line, given);
        assert.equal(verdict.tier, tier, verdict.reason || '(no reason)');
        if (reason) assert.match(verdict.reason, reason);
      });
    }
  });
}

const dirty = (...files) => files.map((file) => ({ code: ' M', path: file }));
const ON_MAIN = { head: 'main' };
const ON_STAGING = { head: 'staging' };
const DETACHED = { head: null };
const UP_MAIN = { branches: { 'feat/login': { upstream: 'origin/main' } } };
const OTHER_TREE = '/work/app-second';
const PEER = { name: 'a1b2c3d4', files: ['src/b.ts'] };

cases('forms that change nothing', [
  ['git commit -h', 'read'],
  ['git push --help', 'read'],
  ['git add -n .', 'read'],
  ['git commit --dry-run -m x', 'read', ON_MAIN],
  ['git push --dry-run origin main', 'read'],
  ['git fetch --dry-run', 'read'],
  ['git pull --dry-run', 'read', ON_MAIN],
  ['git clean -n', 'read'],
  ['git clean -nfd', 'read'],
  ['git rm -n old.ts', 'read'],
  ['git mv -n a.ts b.ts', 'read'],
  ['git tag -v v1.2.3', 'read'],
  ['git rebase --show-current-patch', 'read'],
]);

cases('what is not read at all', [
  ['git gc', 'deny', {}, /not among the git commands/],
  ['git update-ref refs/heads/main HEAD', 'deny'],
  ['git ci -m x', 'deny'],
  ['git push --forc origin feat/login', 'deny', {}, /--forc/],
  ['git branch -v --forc main feat/login', 'deny', {}, /--forc/],
  ['git commit --ame', 'deny'],
  ['git commit -m x {a,--amend}', 'deny', {}, /expands/],
  ['git commit -m {fix,--no-verify}', 'deny', {}, /expands/],
  ['git add {-f,dist/app.js}', 'deny', {}, /expands/],
  ['git commit -m "use {a,b} here"', 'run'],
  ['git checkout -b "$NAME"', 'deny', {}, /value of --b/],
  ['git push --repo="$R"', 'deny', {}, /value of --repo/],
  ['git commit -m "$(date)"', 'run'],
  ['git commit --author="$WHO" -m x', 'run'],
]);

cases('add', [
  ['git add src/a.ts', 'run'],
  ['git add -A', 'run'],
  ['git add', 'run'],
  [
    'git add -A',
    'ask',
    { foreign: ['src/b.ts'], status: dirty('src/a.ts', 'src/b.ts') },
    /src\/b\.ts/,
  ],
  ['git add -A', 'run', { foreign: ['src/b.ts'], status: dirty('src/a.ts') }],
  ['git add src/a.ts', 'run', { foreign: ['src/b.ts'], status: dirty('src/a.ts', 'src/b.ts') }],
  ['git add src', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  ['git add src/', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  ["git add 'src/*.ts'", 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  ['git add src/*.css', 'run', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  ['git add **/*.ts', 'ask', { foreign: ['b.ts'], status: dirty('b.ts') }],
  ['git add .', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts'), prefix: 'src' }],
  ['git add .', 'run', { foreign: ['src/b.ts'], status: dirty('src/b.ts'), prefix: 'docs' }],
  ['git add ../src', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts'), prefix: 'docs' }],
  ['git add :/', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts'), prefix: 'docs' }],
  ['git add SRC/B.ts', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  ['git add -u', 'run', { foreign: ['src/new.ts'], status: [{ code: '??', path: 'src/new.ts' }] }],
  [
    'git add -A',
    'ask',
    { foreign: ['a', 'b', 'c', 'd', 'e'], status: dirty('a', 'b', 'c', 'd', 'e') },
    /a, b, c and 2 more/,
  ],
  ['git add -A', 'ask', { foreign: ['src/b.ts'], status: null }, /could not list/],
  ['git add -p', 'deny', {}, /terminal/],
  ['git add -i', 'deny'],
  ['git add -f dist/app.js', 'ask', {}, /\.gitignore/],
  ['git add "$FILES"', 'ask', {}, /variable/],
  ['git add --pathspec-from-file=list.txt', 'ask', {}, /does not read/],
]);

cases('commit', [
  ['git commit -m "fix"', 'run'],
  ['git commit -m "fix"', 'deny', ON_MAIN, /protected branch "main"/],
  ['git commit -m "fix"', 'deny', { head: 'release/1.2' }],
  ['git commit -m "fix"', 'deny', { head: 'Deploy/Web' }],
  ['git commit -m "fix"', 'deny', { head: 'trunk', remoteDefaults: ['trunk'] }],
  ['git commit -m "fix"', 'deny', { head: 'hotfix-7', protect: ['hotfix-*'] }],
  ['git commit -m "fix"', 'run', { head: 'dev', protect: ['!dev'] }],
  ['git commit -m "fix"', 'deny', { head: 'dev' }],
  ['git commit -m init', 'run', { head: 'main', unborn: true, remotes: [] }],
  ['git commit -m init', 'deny', { head: 'main', unborn: true }],
  ['git commit -m second', 'deny', { head: 'main', remotes: [] }],
  [
    'git commit -m "fix"',
    'run',
    { head: null, operation: { rebase: true, rebaseBranch: 'feat/login' } },
  ],
  [
    'git commit -m "fix"',
    'deny',
    { head: null, operation: { rebase: true, rebaseBranch: 'main' } },
  ],
  ['git commit -m "fix"', 'ask', DETACHED, /detached/],
  ['git commit --amend --no-edit', 'run'],
  ['git commit --amend --no-edit', 'ask', { pushed: true }, /force push/],
  ['git commit --amend -m x', 'deny', { head: 'main', pushed: true }],
  ['git commit --no-verify -m x', 'ask', {}, /hooks/],
  ['git commit -n -m x', 'ask', {}, /hooks/],
  ['git commit -p', 'deny', {}, /terminal/],
  ['git commit --interactive', 'deny'],
  [
    'git commit -m x',
    'ask',
    { foreign: ['src/b.ts'], staged: ['src/a.ts', 'src/b.ts'] },
    /src\/b\.ts/,
  ],
  ['git commit -m x', 'run', { foreign: ['src/b.ts'], staged: ['src/a.ts'] }],
  [
    'git commit -m x -- src/a.ts',
    'run',
    { foreign: ['src/b.ts'], staged: ['src/b.ts'], status: dirty('src/a.ts', 'src/b.ts') },
  ],
  [
    'git commit -m x src/a.ts src/b.ts',
    'ask',
    { foreign: ['src/b.ts'], status: dirty('src/a.ts', 'src/b.ts') },
  ],
  [
    'git commit -i -m x -- src/a.ts',
    'ask',
    { foreign: ['src/b.ts'], staged: ['src/b.ts'], status: dirty('src/a.ts') },
  ],
  ['git commit -am x', 'ask', { foreign: ['src/b.ts'], status: dirty('src/b.ts') }],
  [
    'git commit -am x',
    'run',
    { foreign: ['src/new.ts'], status: [{ code: '??', path: 'src/new.ts' }] },
  ],
  [
    'git commit --no-edit',
    'run',
    { foreign: ['src/b.ts'], staged: ['src/b.ts'], operation: { merge: true } },
  ],
  ['git commit -m x', 'ask', { foreign: ['src/b.ts'], staged: null }, /could not list/],
  ['git commit -m x', 'deny', { headKnown: false }, /did not answer/],
  ['git commit -m x', 'deny', { timedOut: true }, /did not answer/],
]);

// `src/a.ts` holds uncommitted changes of this session and of another one.
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';
const MIXED = { mixed: [{ file: 'src/a.ts', others: [OTHER], staged: false }] };
const MY_PART = { mixed: [{ file: 'src/a.ts', others: [OTHER], staged: true }] };
const THEIR_STAGE = { othersStage: { by: OTHER, files: ['src/b.ts'] } };

cases('a file with the changes of two sessions', [
  [
    'git add src/a.ts',
    'ask',
    { ...MIXED, status: dirty('src/a.ts') },
    /src\/a\.ts as a whole, with the uncommitted changes that session bbbbbbbb made.*`ckit stage` stages only/,
  ],
  ['git add src', 'ask', { ...MIXED, status: dirty('src/a.ts', 'src/c.ts') }],
  ['git add -A', 'ask', { ...MIXED, status: dirty('src/a.ts') }],
  ['git add src/c.ts', 'run', { ...MIXED, status: dirty('src/a.ts', 'src/c.ts') }],
  ['git add src/a.ts', 'run', { ...MIXED, status: dirty('src/c.ts') }],
  ['git add src/a.ts', 'ask', { ...MIXED, status: null }, /could not list.*two sessions/],
  ['git commit -m x -- src/a.ts', 'ask', { ...MIXED, status: dirty('src/a.ts') }, /ckit stage/],
  ['git commit -am x', 'ask', { ...MIXED, status: dirty('src/a.ts') }, /git commit --all would/],
  ['git commit -m x', 'ask', { ...MIXED, staged: ['src/a.ts'] }, /as a whole/],
  ['git commit -m x', 'run', { ...MIXED, staged: ['src/c.ts'] }],
  // After `ckit stage` the index holds this session's part alone.
  ['git commit -m x', 'run', { ...MY_PART, staged: ['src/a.ts'] }],
  ['git commit -m x -- src/a.ts', 'ask', { ...MY_PART, status: dirty('src/a.ts') }],
  ['git commit -am x', 'ask', { ...MY_PART, status: dirty('src/a.ts') }],
  ['git add src/a.ts', 'ask', { ...MY_PART, status: dirty('src/a.ts') }],
  ['git commit --no-edit', 'run', { ...MIXED, staged: ['src/a.ts'], operation: { merge: true } }],
]);

cases('what another session staged for itself', [
  [
    'git commit -m x',
    'ask',
    { ...THEIR_STAGE, staged: ['src/a.ts', 'src/b.ts'] },
    /what session bbbbbbbb staged with `ckit stage`.*src\/b\.ts\. Let that session commit first/,
  ],
  ['git commit -m x', 'run', { ...THEIR_STAGE, staged: ['src/a.ts'] }],
  ['git commit -m x -- src/a.ts', 'run', { ...THEIR_STAGE, status: dirty('src/a.ts') }],
  ['git commit -m x', 'ask', { ...THEIR_STAGE, staged: null }, /could not list/],
]);

cases('push without a refspec', [
  ['git push', 'run'],
  ['git push origin', 'run'],
  ['git push', 'deny', ON_MAIN, /protected branch "main".*git push -u origin HEAD/],
  ['git push', 'run', UP_MAIN],
  ['git push', 'deny', { ...UP_MAIN, config: { 'push.default': 'upstream' } }, /"main"/],
  ['git push', 'deny', { ...UP_MAIN, config: { 'push.default': 'tracking' } }],
  ['git push', 'run', { ...UP_MAIN, config: { 'push.default': 'current' } }],
  ['git push', 'deny', { config: { 'push.default': 'matching' } }, /matching/],
  ['git push', 'deny', { config: { 'push.default': 'nothing' } }],
  [
    'git push',
    'deny',
    { config: { 'remote.origin.push': 'refs/heads/*:refs/heads/*' } },
    /remote\.origin\.push/,
  ],
  ['git push', 'deny', DETACHED, /detached/],
  ['git push', 'ask', { config: { 'push.followtags': 'true' } }, /followTags/],
  ['git push', 'ask', { config: { 'push.pushoption': 'ci.skip' } }, /pushOption/],
  ['git push', 'deny', { config: { 'remote.origin.mirror': 'true' } }, /mirror/],
  ['git push --repo=fork', 'run', { remotes: ['origin', 'fork'] }],
  [
    'git push',
    'run',
    { remotes: ['origin', 'fork'], config: { 'branch.feat/login.pushremote': 'fork' } },
  ],
  ['git push', 'ask', { remotes: ['upstream', 'fork'] }, /"origin", which is not a remote/],
  ['git push', 'run', { remotes: ['upstream'] }],
  ['git push', 'deny', { timedOut: true }, /did not answer/],
]);

cases('push with refspecs', [
  ['git push -u origin HEAD', 'run'],
  ['git push origin HEAD', 'deny', ON_MAIN],
  ['git push origin @', 'run'],
  ['git push origin HEAD', 'deny', DETACHED, /HEAD:<branch>/],
  ['git push origin feat/login', 'run'],
  ['git push origin "feat/login"', 'run'],
  ['git push origin main', 'deny', {}, /protected branch "main" on "origin"/],
  ['git push origin deploy/web', 'deny'],
  ['git push origin feat/login:main', 'deny'],
  ['git push origin HEAD:refs/heads/MAIN', 'deny'],
  ['git push origin feat/login:heads/main', 'deny', {}, /plainly/],
  ['git push origin feat/login:HEAD', 'deny', {}, /plainly/],
  ['git push origin HEAD:refs/for/main', 'ask', {}, /neither a branch nor a tag/],
  ['git push origin HEAD~1:feat/login', 'run'],
  ['git push origin main:feat/copy', 'run'],
  ['git push . feat/login:main', 'deny'],
  ['git push . feat/login:scratch', 'run'],
  ['git push https://example.com/team/app.git feat/login', 'ask', {}, /not a remote/],
  ['git push elsewhere feat/login', 'ask', {}, /not a remote/],
  ['git push origin feat/login fix/typo:staging', 'deny', {}, /"staging"/],
  ['git push origin :main', 'deny'],
  ['git push origin :fix/typo', 'ask', {}, /delete branch "fix\/typo"/],
  ['git push origin --delete fix/typo', 'ask'],
  ['git push origin -d main', 'deny'],
  ['git push -fu origin feat/login', 'ask', {}, /overwrite/],
  ['git push --force-with-lease', 'ask'],
  ['git push --force-with-lease=feat/login origin feat/login', 'ask'],
  ['git push origin +feat/login', 'ask', {}, /\+/],
  ["git push origin 'refs/heads/*:refs/heads/*'", 'deny', {}, /wildcard/],
  ['git push origin :', 'deny', {}, /does not name one branch/],
  ['git push origin HEAD:', 'deny'],
  ['git push --all origin', 'deny', {}, /every local branch/],
  ['git push --mirror', 'deny'],
  ['git push --prune origin', 'deny'],
  ['git push --exec=/tmp/x origin feat/login', 'deny'],
  ['git push origin v1.2.3', 'ask', { tags: ['v1.2.3'] }, /tag "v1\.2\.3"/],
  ['git push origin tag v1.2.3', 'ask', {}, /tag/],
  ['git push --tags', 'ask'],
  ['git push --follow-tags', 'ask'],
  ['git push origin refs/tags/v1', 'ask'],
  [
    'git push -o merge_request.create -o merge_request.merge_when_pipeline_succeeds origin feat/login',
    'ask',
    {},
    /push option/,
  ],
  ['git push --no-verify', 'ask', {}, /pre-push/],
  ['git push --recurse-submodules=on-demand', 'ask'],
  ['git push --recurse-submodules check origin feat/login', 'run'],
  ['git push origin "$BRANCH"', 'deny', {}, /variable/],
  [
    'git push -u origin "$(git branch --show-current)"',
    'deny',
    {},
    /HEAD stands for the current branch/,
  ],
  ['git push "$REMOTE" feat/login', 'deny'],
  ['git push origin feat/login:{main,staging}', 'deny', {}, /expands/],
  ['git push origin feat/log*', 'deny'],
  [
    'git push -u origin feat/login',
    'deny',
    { ...UP_MAIN, config: { 'push.default': 'upstream' } },
    /"main"/,
  ],
  ['git push origin HEAD', 'run', { ...UP_MAIN, config: { 'push.default': 'upstream' } }],
  [
    'git push origin feat/login',
    'deny',
    { config: { 'remote.origin.push': 'refs/heads/feat/*:refs/heads/main' } },
    /remote\.origin\.push/,
  ],
  [
    'git push origin feat/login:feat/login',
    'run',
    { config: { 'remote.origin.push': 'refs/heads/feat/*:refs/heads/main' } },
  ],
]);

cases('fetch', [
  ['git fetch', 'run'],
  ['git fetch origin', 'run'],
  ['git fetch --all --prune', 'run'],
  ['git fetch origin main', 'run'],
  ['git fetch origin tag v1', 'run'],
  ['git fetch --multiple origin fork', 'run'],
  ['git fetch origin main:main', 'run'],
  [
    'git fetch origin main:main',
    'deny',
    { branches: { main: { upstream: 'origin/main', worktree: OTHER_TREE } } },
  ],
  ['git fetch origin main:main', 'deny', ON_MAIN],
  ['git fetch fork main:main', 'deny', { remotes: ['origin', 'fork'] }],
  ['git fetch origin +main:main', 'deny'],
  ['git fetch -f origin main:main', 'deny'],
  ['git fetch origin feat/login:main', 'deny', {}, /protected local branch "main"/],
  ['git fetch origin feat/login:heads/main', 'deny'],
  ['git fetch origin staging:staging', 'run'],
  ['git fetch elsewhere staging:staging', 'deny'],
  ['git fetch origin feat/new:feat/new', 'run'],
  ['git fetch origin +feat/other:feat/other', 'ask', {}, /overwrite local branch/],
  ['git fetch origin feat/login:feat/login', 'deny', {}, /is open in/],
  ['git fetch -u origin main:main', 'deny', {}, /checked out/],
  ['git fetch --refmap=+refs/heads/feat/login:refs/heads/main origin feat/login', 'deny'],
  ["git fetch origin '+refs/heads/*:refs/heads/*'", 'deny', {}, /wildcard/],
  ["git fetch origin '+refs/heads/*:refs/remotes/origin/*'", 'run'],
  ['git fetch origin main:refs/remotes/origin/main', 'run'],
  ['git fetch origin feat/login:refs/remotes/origin/main', 'deny', {}, /no longer shows/],
  ['git fetch origin refs/pull/7/head:refs/pr/7', 'ask'],
  ['git fetch origin main:FETCH_HEAD', 'deny'],
  ['git fetch origin +refs/tags/v1:refs/tags/v1', 'ask'],
  ['git fetch --prune-tags', 'ask'],
  ['git fetch "$R"', 'deny'],
  ['git fetch origin "$SPEC"', 'deny'],
  ['git fetch --set-upstream origin feat/login', 'run'],
  ['git fetch --set-upstream origin feat/login', 'deny', ON_MAIN, /upstream of protected/],
  ['git fetch --upload-pack=/tmp/x origin', 'deny'],
]);

cases('pull', [
  ['git pull', 'run'],
  ['git pull', 'run', { config: { 'pull.rebase': 'true' } }],
  ['git pull --rebase', 'run'],
  ['git pull origin main', 'run'],
  ['git pull --rebase origin main', 'ask', {}, /rewrite the commits of "feat\/login"/],
  ['git pull origin main', 'ask', { config: { 'branch.feat/login.rebase': 'true' } }],
  ['git pull --no-rebase origin main', 'run', { config: { 'pull.rebase': 'true' } }],
  ['git pull --rebase=false origin main', 'run'],
  ['git pull --rebase=interactive', 'deny', {}, /terminal/],
  ['git pull --autostash', 'ask', {}, /autostash/],
  ['git pull', 'ask', { config: { 'merge.autostash': 'true' } }],
  ['git pull --rebase', 'ask', { config: { 'rebase.autostash': 'true' } }],
  ['git pull --rebase --no-autostash', 'run', { config: { 'rebase.autostash': 'true' } }],
  ['git pull', 'deny', ON_MAIN, /git pull --ff-only\.$/],
  ['git pull --ff-only', 'run', ON_MAIN],
  ['git pull --ff-only origin main', 'run', ON_MAIN],
  ['git pull --ff-only origin', 'run', ON_MAIN],
  ['git pull --ff-only origin feat/login', 'deny', ON_MAIN],
  ['git pull --ff-only fork main', 'deny', { head: 'main', remotes: ['origin', 'fork'] }],
  ['git pull --ff-only --no-ff', 'deny', ON_MAIN],
  ['git pull --ff-only --squash', 'deny', ON_MAIN],
  ['git pull --rebase', 'deny', ON_MAIN],
  [
    'git pull --ff-only',
    'deny',
    { head: 'main', config: { 'pull.rebase': 'true' } },
    /--no-rebase/,
  ],
  ['git pull --ff-only --no-rebase', 'run', { head: 'main', config: { 'pull.rebase': 'true' } }],
  ['git pull --ff-only origin staging', 'run', ON_STAGING],
  ['git pull . feat/login', 'deny', ON_STAGING],
  ['git pull --ff-only origin main:main', 'deny', ON_MAIN],
  ['git pull', 'ask', DETACHED, /detached/],
  ['git pull origin main:main', 'run'],
  ['git pull origin feat/login:feat/login', 'deny', {}, /is open in/],
  ['git pull "$R" main', 'deny'],
  ['git pull --set-upstream origin feat/login', 'run'],
]);

cases('merge', [
  ['git merge origin/main', 'run'],
  ['git merge --no-ff feat/other', 'run'],
  ['git merge --squash feat/other', 'run'],
  ['git merge -', 'run'],
  ['git merge feat/login', 'deny', ON_STAGING, /protected branch "staging"/],
  ['git merge --ff-only origin/main', 'run', ON_MAIN],
  ['git merge --ff-only @{u}', 'run', ON_MAIN],
  ['git merge --ff-only origin/staging', 'run', ON_STAGING],
  ['git merge origin/main', 'deny', ON_MAIN],
  ['git merge --ff-only feat/login', 'deny', ON_MAIN],
  ['git merge --ff-only origin/main feat/login', 'deny', ON_MAIN],
  ['git merge --abort', 'run', ON_MAIN],
  ['git merge --continue', 'deny', ON_MAIN],
  ['git merge --continue', 'run'],
  ['git merge --autostash feat/other', 'ask'],
  ['git merge feat/other', 'ask', { config: { 'merge.autostash': 'true' } }],
  ['git merge --no-verify feat/other', 'ask'],
  ['git merge "$B"', 'deny', {}, /variable/],
  ['git merge feat/other', 'ask', DETACHED],
]);

cases('rebase', [
  ['git rebase origin/main', 'ask', {}, /rewrites the commits of "feat\/login"/],
  ['git rebase origin/main', 'deny', ON_MAIN],
  ['git rebase --onto feat/login HEAD~2 main', 'deny', {}, /protected branch "main"/],
  ['git rebase --root main', 'deny'],
  ['git rebase origin/main refs/heads/main', 'deny'],
  ["git rebase -x 'make test' HEAD~1", 'deny', {}, /--exec/],
  ['git rebase -i HEAD~3', 'deny', {}, /terminal/],
  ['git rebase --edit-todo', 'deny'],
  ['git rebase --abort', 'run'],
  [
    'git rebase --continue',
    'run',
    { head: null, operation: { rebase: true, rebaseBranch: 'feat/login' } },
  ],
  [
    'git rebase --continue',
    'deny',
    { head: null, operation: { rebase: true, rebaseBranch: 'main' } },
  ],
  ['git rebase --skip', 'deny', { head: null, operation: { rebase: true, rebaseBranch: 'main' } }],
  ['git rebase origin/main', 'deny', { config: { 'rebase.updaterefs': 'true' } }, /update-refs/],
  ['git rebase --no-update-refs origin/main', 'ask', { config: { 'rebase.updaterefs': 'true' } }],
  ['git rebase --update-refs origin/main', 'deny'],
  ['git rebase origin/main', 'ask', DETACHED, /detached HEAD/],
  ['git rebase "$BASE"', 'deny'],
]);

cases('cherry-pick, revert and am', [
  ['git cherry-pick abc1234', 'run'],
  ['git cherry-pick -x abc1234 def5678', 'run'],
  ['git cherry-pick main~2..main', 'run'],
  ['git cherry-pick abc1234', 'deny', ON_MAIN, /protected branch "main"/],
  ['git cherry-pick --continue', 'deny', ON_STAGING],
  ['git cherry-pick --continue', 'run'],
  ['git cherry-pick --abort', 'run', ON_MAIN],
  ['git cherry-pick "$SHA"', 'deny', {}, /variable/],
  ['git cherry-pick abc1234', 'ask', DETACHED],
  ['git revert HEAD~1', 'run'],
  ['git revert --no-edit abc1234', 'deny', ON_MAIN],
  ['git am -3 fix.mbox', 'run'],
  ['git am fix.mbox', 'deny', ON_MAIN],
  ['git am -i fix.mbox', 'deny', {}, /terminal/],
  ['git am --abort', 'run', ON_MAIN],
  ['git am --show-current-patch', 'read'],
]);

cases('reset', [
  ['git reset', 'run'],
  ['git reset HEAD', 'run'],
  ['git reset HEAD src/a.ts', 'run'],
  ['git reset -- src/a.ts', 'run'],
  ['git reset src/a.ts', 'run'],
  ['git reset -q HEAD -- src/a.ts', 'run'],
  ['git reset', 'run', ON_MAIN],
  ['git reset --soft HEAD', 'run', ON_MAIN],
  ['git reset --soft HEAD~1', 'ask', {}, /move "feat\/login"/],
  ['git reset HEAD~1', 'ask'],
  ['git reset abc1234', 'ask'],
  ['git reset abc1234 --', 'ask'],
  ['git reset --hard', 'ask', {}, /discards uncommitted changes/],
  ['git reset --hard HEAD~3 --', 'ask', {}, /discards uncommitted changes/],
  ['git reset --hard', 'ask', ON_MAIN],
  ['git reset --hard origin/main', 'deny', ON_MAIN, /move protected branch "main"/],
  ['git reset --soft HEAD~1', 'deny', ON_MAIN],
  ['git reset HEAD~1', 'deny', ON_MAIN],
  ['git reset --keep origin/main', 'deny', ON_MAIN],
  ['git reset -p', 'deny', {}, /terminal/],
  ['git reset "$X"', 'deny', {}, /variable/],
  ['git reset --hard "$X"', 'deny'],
  ['git reset --hard HEAD~1', 'ask', DETACHED, /detached HEAD/],
]);

cases('restore', [
  ['git restore --staged src/a.ts', 'run'],
  ['git restore -S .', 'run'],
  ['git restore -SW src/a.ts', 'ask'],
  ['git restore src/a.ts', 'ask', {}, /overwrites files/],
  ['git restore --source=HEAD~1 src/a.ts', 'ask'],
  ['git restore -p', 'deny'],
]);

cases('checkout and switch', [
  ['git checkout -b feat/new origin/main', 'run'],
  [
    'git checkout -b feat/new origin/main',
    'ask',
    { others: [PEER], status: dirty('src/b.ts') },
    /uncommitted work of another session.*a1b2c3d4/,
  ],
  ['git checkout -b feat/new origin/main', 'run', { others: [PEER], status: dirty('src/a.ts') }],
  ['git switch main', 'run', { others: [PEER] }],
  [
    'git switch main',
    'ask',
    {
      others: [PEER, { name: 'e5f6a7b8', files: ['docs/c.md'] }],
      status: dirty('src/b.ts', 'docs/c.md'),
    },
    /2 other sessions/,
  ],
  ['git switch main', 'ask', { others: [PEER], status: null }, /a1b2c3d4/],
  ['git checkout -b staging origin/staging', 'run'],
  ['git switch -c staging origin/staging', 'run'],
  ['git switch -c staging refs/remotes/origin/staging', 'run'],
  ['git checkout -b staging', 'deny', {}, /protected name "staging"/],
  ['git checkout -b staging origin/main', 'deny'],
  ['git checkout -b staging elsewhere/staging', 'deny'],
  ['git checkout -B main feat/login', 'deny', {}, /move protected branch "main"/],
  ['git switch -C staging', 'deny'],
  ['git switch -C feat/other origin/main', 'ask', {}, /move existing branch "feat\/other"/],
  ['git switch -C feat/new origin/main', 'run'],
  [
    'git switch -C feat/other origin/main',
    'deny',
    { branches: { 'feat/other': { worktree: OTHER_TREE } } },
    /is open in/,
  ],
  ['git switch main', 'run'],
  ['git switch -', 'run'],
  ['git checkout -', 'run'],
  ['git checkout main', 'run'],
  ['git checkout main --', 'run'],
  ['git checkout staging', 'run'],
  ['git checkout HEAD~1', 'run'],
  ['git switch --detach origin/main', 'run'],
  ['git checkout --orphan pages', 'run'],
  ['git switch --orphan main', 'deny'],
  ['git checkout src/a.ts', 'ask', { files: ['src/a.ts'] }, /overwrites files/],
  ['git checkout -- src/a.ts', 'ask'],
  ['git checkout HEAD~1 src/a.ts', 'ask'],
  ['git checkout HEAD -- src/a.ts', 'ask'],
  ['git checkout .', 'ask'],
  ["git checkout '*.ts'", 'ask'],
  ['git checkout --ours src/a.ts', 'ask'],
  ['git checkout main', 'ask', { files: ['main'] }],
  ['git checkout -f main', 'ask', {}, /discard/],
  ['git switch --discard-changes main', 'ask'],
  ['git checkout -m main', 'ask'],
  ['git checkout -p', 'deny', {}, /terminal/],
  ['git checkout --ignore-other-worktrees main', 'deny'],
  ['git checkout "$B"', 'deny', {}, /variable/],
  ['git checkout "$B" --', 'deny'],
  ['git checkout -b feat/new "$START"', 'deny'],
  ['git switch -c "$N"', 'deny'],
]);

cases('branch', [
  ['git branch feat/new', 'run'],
  ['git branch feat/new origin/main', 'run'],
  ['git branch -v feat/new', 'run'],
  ['git branch -v release/9.9', 'deny', {}, /protected name "release\/9\.9"/],
  ['git branch staging origin/staging', 'run'],
  ['git branch --track staging origin/staging', 'run'],
  ['git branch staging', 'deny'],
  ['git branch main origin/main', 'deny', {}, /move protected branch "main"/],
  ['git branch -f main feat/login', 'deny'],
  ['git branch -f feat/other origin/main', 'ask', {}, /move existing branch/],
  ['git branch -f feat/new origin/main', 'run'],
  ['git branch -f feat/login origin/main', 'deny', {}, /is open in/],
  ['git branch -m main trunk', 'deny', {}, /rename protected branch "main"/],
  ['git branch -m feat/login main', 'deny'],
  ['git branch -m feat/renamed', 'run'],
  ['git branch -m feat/other feat/renamed', 'run'],
  ['git branch -M feat/login feat/other', 'ask', {}, /overwrites branch "feat\/other"/],
  ['git branch -c feat/login feat/copy', 'run'],
  ['git branch -c main feat/from-main', 'run'],
  [
    'git branch -m feat/other feat/renamed',
    'deny',
    { branches: { 'feat/other': { worktree: OTHER_TREE } } },
  ],
  ['git branch -u origin/feat/login main', 'deny', {}, /upstream of protected branch "main"/],
  ['git branch -u origin/main', 'run'],
  ['git branch --set-upstream-to=origin/main feat/other', 'run'],
  ['git branch --unset-upstream', 'run'],
  ['git branch --unset-upstream', 'deny', ON_MAIN],
  ['git branch -d fix/typo', 'run'],
  ['git branch -d fix/typo feat/other', 'run'],
  ['git branch -D fix/typo', 'ask', {}, /merged nowhere/],
  ['git branch -d main', 'deny', {}, /delete protected branch "main"/],
  ['git branch -d fix/typo main', 'deny'],
  ['git branch -d feat/login', 'deny', {}, /is open in/],
  ['git branch -d -r origin/feat/login', 'ask', {}, /fetch/],
  ['git branch -d -r origin/HEAD', 'deny', {}, /default branch/],
  ['git branch --edit-description', 'deny', {}, /terminal/],
  ['git branch "$N"', 'deny', {}, /variable/],
  ['git branch -d "$N"', 'deny'],
  ['git branch feat/new "$START"', 'deny'],
]);

cases('tag', [
  ['git tag v1.2.3', 'run'],
  ['git tag --sort=refname v1.2.3', 'run'],
  ['git tag -a v2.0.0 -m "release"', 'run'],
  ['git tag v1.2.3 HEAD~1', 'run'],
  ['git tag main', 'deny', {}, /name of protected branch "main"/],
  ['git tag -f v1.2.3', 'ask', {}, /moves a tag/],
  ['git tag -d v1.2.3', 'run'],
  ['git tag "$V"', 'deny'],
]);

cases('stash', [
  ['git stash', 'ask', {}, /out of the working tree/],
  ['git stash -u', 'ask'],
  ['git stash push -m wip -- src/a.ts', 'ask'],
  ['git stash save "wip"', 'ask'],
  ['git stash pop', 'run'],
  ['git stash apply stash@{1}', 'run'],
  ['git stash drop', 'ask', {}, /for good/],
  ['git stash clear', 'ask'],
  ['git stash -p', 'deny', {}, /terminal/],
  ['git stash -a', 'deny', {}, /ignored files/],
  ['git stash branch release/1.3', 'deny'],
  ['git stash branch feat/rescue', 'ask', {}, /switches to a new branch/],
  ['git stash frobnicate', 'deny'],
]);

cases('clean, rm, mv and apply', [
  ['git clean -fd', 'ask', {}, /for good/],
  ['git clean -f', 'ask'],
  ['git clean -fdx', 'deny', {}, /ignored files/],
  ['git clean -fX', 'deny'],
  ['git clean -i', 'deny'],
  ['git rm old.ts', 'run'],
  ['git rm -r --cached build', 'run'],
  ['git rm -f old.ts', 'ask'],
  ['git rm src/b.ts', 'ask', { foreign: ['src/b.ts'] }, /src\/b\.ts/],
  ['git rm src/a.ts', 'run', { foreign: ['src/b.ts'] }],
  ['git mv a.ts b.ts', 'run'],
  ['git mv -f a.ts b.ts', 'ask'],
  ['git mv src/b.ts src/c.ts', 'ask', { foreign: ['src/b.ts'] }],
  ['git apply fix.patch', 'run'],
  ['git apply -p1 --index fix.patch', 'run'],
  ['git apply --unsafe-paths fix.patch', 'deny'],
  ['git apply "$PATCH"', 'ask'],
]);

cases('worktree, init and clone', [
  ['git worktree add ../feat-x', 'run'],
  ['git worktree add ../staging', 'deny', {}, /protected name "staging".*-b <name>/],
  ['git worktree add ../main', 'run'],
  ['git worktree add ../x main', 'run'],
  ['git worktree add -b feat/y ../y origin/main', 'run'],
  ['git worktree add -b staging ../s origin/staging', 'run'],
  ['git worktree add -b staging ../s', 'deny'],
  ['git worktree add -B main ../m', 'deny', {}, /move protected branch "main"/],
  ['git worktree add -B feat/other ../o', 'ask'],
  ['git worktree add --detach ../staging', 'run'],
  ['git worktree add -f ../x feat/login', 'ask'],
  ['git worktree add "$DIR"', 'ask'],
  ['git worktree remove ../x', 'ask'],
  ['git worktree prune', 'ask'],
  ['git worktree frob', 'deny'],
  ['git init', 'ask', {}, /nested repository/],
  ['git init', 'run', { top: null, gitDir: null }],
  ['git init -b trunk app', 'run', { top: null, gitDir: null }],
  ['git init --template=/tmp/t', 'deny'],
  ['git clone https://example.com/team/app.git', 'run'],
  ['git clone --depth 1 https://example.com/team/app.git app', 'run'],
  ['git clone -c core.hooksPath=/tmp/h https://example.com/team/app.git', 'deny'],
  ['git clone "$URL"', 'ask'],
]);

describe('what a verdict carries besides its tier', () => {
  test('a refusal for a protected branch names that branch', () => {
    assert.equal(judge('git commit -m x', ON_MAIN).protected, 'main');
    assert.equal(judge('git push origin feat/login:Staging').protected, 'Staging');
    assert.equal(judge('git merge feat/login', ON_STAGING).protected, 'staging');
    assert.equal(judge('git commit -m x').protected, undefined);
  });

  test('a switch taints the branch, also when it has to be asked', () => {
    assert.equal(judge('git switch main').taint, 'branch');
    assert.equal(judge('git checkout -b feat/new').taint, 'branch');
    const shared = { others: [PEER], status: dirty('src/b.ts') };
    assert.equal(judge('git switch main', shared).tier, 'ask');
    assert.equal(judge('git switch main', shared).taint, 'branch');
    assert.equal(judge('git stash branch feat/rescue').taint, 'branch');
    assert.equal(judge('git rebase origin/main feat/other').taint, 'branch');
    assert.equal(judge('git branch -m feat/renamed').taint, 'branch');
    assert.equal(judge('git branch -m feat/other feat/renamed').taint, undefined);
    assert.equal(judge('git rebase origin/main').taint, undefined);
    assert.equal(judge('git checkout -- src/a.ts').taint, undefined);
  });

  test('a changed upstream and a new repository or work tree taint too', () => {
    assert.equal(judge('git push -u origin HEAD').taint, 'upstream');
    assert.equal(judge('git push -fu origin feat/login').taint, 'upstream');
    assert.equal(judge('git branch -u origin/main').taint, 'upstream');
    assert.equal(judge('git fetch --set-upstream origin feat/login').taint, 'upstream');
    assert.equal(judge('git pull --set-upstream origin feat/login').taint, 'upstream');
    assert.equal(judge('git worktree add ../feat-x').taint, 'repository');
    assert.equal(judge('git init', { top: null, gitDir: null }).taint, 'repository');
    assert.equal(judge('git clone https://example.com/team/app.git').taint, 'repository');
    assert.equal(judge('git push origin HEAD').taint, undefined);
    assert.equal(judge('git commit -m x').taint, undefined);
  });

  test('a run carries no reason, an ask and a refusal always do', () => {
    assert.equal(judge('git commit -m x').reason, '');
    assert.ok(judge('git stash').reason.length > 20);
    assert.ok(judge('git commit -m x', ON_MAIN).reason.length > 20);
  });
});
