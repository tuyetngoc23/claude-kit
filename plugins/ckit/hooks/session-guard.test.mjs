// Run: node --test hooks/session-guard.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-')));
fs.mkdirSync(path.join(root, 'src/app'), { recursive: true });
fs.writeFileSync(path.join(root, 'src/app/a.ts'), 'export const a = 1;\n');
fs.writeFileSync(
  path.join(root, 'package.json'),
  JSON.stringify({
    scripts: {
      ng: 'ng',
      start: 'ng serve',
      build: 'ng build',
      watch: 'ng build --watch --configuration development',
      test: 'ng test',
      lint: 'eslint . --max-warnings 0',
      clean: 'rm -rf .turbo && rm -rf node_modules && rm -rf .angular',
    },
  }),
);
spawnSync('git', ['init', '-q', root]);
const state = path.join(root, '.ckit-state');
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = state;
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.ckit-config');
// A list as a dry run of `ckit cache clean` leaves it: the guard reads it to say what would go.
const CACHE_PLAN = 'abc123-0a1b2c';
function writeCachePlan(dir) {
  const item = (name, bytes) => ({
    category: 'claude-logs',
    path: path.join(root, name),
    kind: 'file',
    bytes,
    stamp: { dev: 1, ino: 1 },
  });
  const items = [item('one.jsonl', 2048), item('two.jsonl', 4096)];
  const plan = {
    version: 1,
    id: CACHE_PLAN,
    at: Date.now(),
    expires: Date.now() + 1_500_000,
    items,
  };
  fs.mkdirSync(path.join(dir, 'cache', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cache', 'plans', `${CACHE_PLAN}.json`), JSON.stringify(plan));
}
writeCachePlan(state);
const { evaluateCommand } = await import('../src/lib/policy.mjs');
const { toRepoPath } = await import('../src/lib/manifest.mjs');
const { SESSIONS_DIR, projectHash } = await import('../src/lib/root.mjs');
const { clearHead, interrupted, notified, planHead, queued, toolResult, typed, writeTranscript } =
  await import('../src/lib/transcript-fixture.mjs');
const hook = fileURLToPath(new URL('./session-guard.mjs', import.meta.url));

// The repository once more, as `/tmp` leads to `/private/tmp` on macOS.
const linked = `${root}-linked`;
fs.symlinkSync(root, linked);
const caseful =
  process.platform === 'darwin' && fs.existsSync(path.join(root, 'SRC'))
    ? false
    : 'this disk tells upper from lower case';

after(() => [linked, root].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

// The lists below are the "readonly" mode; the other modes name themselves.
const evaluate = (command, { manifest = [], cwd = root, git = 'readonly', ...rest } = {}) =>
  evaluateCommand(command, { cwd, manifest: new Set(manifest), git, ...rest });

const ALLOW = [
  'git status --porcelain',
  'GIT_OPTIONAL_LOCKS=0 git status',
  'git -C . --no-pager log -1',
  'git -c color.ui=never diff --stat',
  'git log --grep commit',
  'git show HEAD:src/app/a.ts',
  'git diff --no-index -U0 a b',
  'git grep -n "git push"',
  'echo "git commit -m x"',
  '# git push',
  'git stash list',
  'git stash show -p stash@{0}',
  'git worktree list',
  'git reflog -5',
  'git notes list',
  'git submodule status',
  'git remote -v',
  "git tag -l 'v*'",
  'git branch -a -v',
  'git branch --show-current',
  'git branch --merged main',
  "git branch -vl 'feat/*'",
  "git branch --list 'feat/*' -v",
  'git branch -r --contains HEAD',
  "git tag -n3 -l 'v*'",
  'git tag -v v1',
  'git tag --sort=-creatordate',
  'git log --oneline -5',
  'git symbolic-ref -q --short HEAD',
  'git config --type=bool --get core.bare',
  'git archive --format=tar HEAD',
  'git interpret-trailers --if-exists=add --parse msg.txt',
  'git config --get user.email',
  'git config user.name',
  'git help commit',
  'git --version',
  'ckit herdr',
  'ckit herdr status',
  'ckit herdr decline',
  'ckit herdr pane-colors',
  'ckit herdr apply --help',
  'ckit queue',
  'ckit queue status --json',
  'ckit queue release --help',
  'ckit stage --dry-run',
  'ckit stage src/app --check',
  'ckit stage --help',
  'ckit cache',
  'ckit cache status --all --json',
  'ckit cache clean',
  'ckit cache clean --only npx,claude-logs --older 7 --list',
  `ckit cache clean --plan ${CACHE_PLAN} --help`,
  'command -v git',
  "cat <<'EOF' > /tmp/x\ngit commit -am x\nEOF",
  'for f in $(git ls-files src | head -3); do wc -l "$f"; done',
  'git diff > /tmp/d.patch',
  'ls -la && cat package.json | head',
  'ng test --watch=false --include src/app/a.spec.ts',
  'pnpm ng test --watch=false --include src/app/a.spec.ts',
  'ng build --configuration development --output-path /tmp/ngv',
  'npx prettier --check src/app/a.ts',
  'pnpm lint',
  'ckit verify abcdef12',
  'rm -rf /tmp/scratch',
  'ckit guard status',
  'ckit guard run --label build -- ng build --output-path /tmp/ngv',
  "ckit guard run --shell 'git status && ls'",
  "node /opt/plugins/ckit/bin/ckit guard run --shell 'ls'",
  'ckit serve ensure -- ng serve --port 4201',
  "ckit serve ensure --port 4201 --shell 'cd src && pnpm start'",
  'ckit serve status && ckit serve stop --force',
  'vitest run src/app/a.spec.ts',
  'vitest related --run src/app/a.ts',
  'npx vitest run src/app/a.spec.ts',
  'node node_modules/.bin/vitest run src/app/a.spec.ts',
  'vite build --outDir /tmp/vout',
  'storybook build -o /tmp/sb',
  'bun run lint',
  'bun x prettier --check src/app/a.ts',
  // What macOS and zsh put before a command: around a read, and with no command at all.
  'arch',
  'arch -arm64 git status',
  'caffeinate -t 60',
  'caffeinate -i -w 1 git status',
  'xcrun --find git',
  'script -q /dev/null git status',
  "gsed -n '1,3p' package.json",
  'repeat 3 git status',
  '[[ -d .git ]] && git status',
  'trash /tmp/scratch',
];

const DENY = [
  'ckit herdr apply --colors "$MODE"',
  'ckit herdr "$ACTION"',
  'ckit queue release "$SESSION"',
  'ckit queue "$ACTION"',
  'ckit cache clean --plan "$PLAN"',
  'ckit cache "$ACTION"',
  'ckit cache clean $FLAGS',
  `ckit cache clean --plan ${CACHE_PLAN} --yes`,
  'ckit cache clean --plan zzz999-ffffff',
  'git commit -m x',
  'git -C . commit',
  'git -c user.name=x commit',
  'GIT_DIR=.git git commit',
  'FOO="a b" git push',
  'git --git-dir=.git --work-tree=. commit',
  '/usr/bin/git push',
  '"C:\\Program Files\\Git\\cmd\\git.exe" push',
  '\\git push',
  "g''it push",
  "git 'push'",
  "bash -c 'git push'",
  'sh -lc "cd src && git add ."',
  'eval "git reset --hard"',
  'echo $(git stash)',
  'echo `git clean -fd`',
  'ckit guard run git push',
  'ckit guard run --label default git push',
  'function f { git push; }; f',
  '(cd src; git checkout -- .)',
  'f(){ git push; }; f',
  'if git push; then echo ok; fi',
  'env X=1 git push',
  'sudo -u me git push',
  'timeout -s KILL 5 git push',
  'nice -n 5 git gc',
  'xargs -n1 git add < list.txt',
  'find src -exec git add {} +',
  'git stash',
  'git stash -u',
  'git stash pop',
  'git branch feat-x',
  'git branch -dr origin/x',
  'git branch -v feat-x',
  'git branch --verbose feat-x',
  'git branch -a feat-x',
  'git branch --del feat-x',
  'git branch --forc feat-x main',
  'git branch --set-upstream-t=origin/x',
  'git tag v1',
  'git tag --sort=refname v9',
  "git tag --format='%(refname)' v9",
  'git tag --del v1',
  'git symbolic-ref -qd HEAD',
  'git symbolic-ref --del HEAD',
  'git config user.name X',
  'git config --list',
  'git config --uns user.name',
  'git config --remove-s core',
  'git config -zl',
  'git archive -oout.tar HEAD',
  'git archive --outp=out.tar HEAD',
  'git apply --stat --app fix.patch',
  'git fsck --lost',
  'git interpret-trailers --in-pl msg.txt',
  'git grep --open-files x',
  'git stash -- list',
  'FOO+=x git push',
  'list[0]=x git push',
  'git remote add upstream x',
  'git worktree add ../w',
  'git reflog expire --all',
  "git -c core.fsmonitor='touch /tmp/p' status",
  "git -c alias.x='!rm -rf .' x",
  'git --exec-path=/tmp status',
  'git co main',
  'G=git; $G push',
  'git $(echo push)',
  'git commit -m "unterminated',
  "bash <<'EOF'\ngit push\nEOF",
  'git diff --output=o.txt',
  'git format-patch -1',
  'git grep -O x',
  'git switch -c feat',
  'git restore src/app/a.ts',
  'git checkout -- src/app/a.ts',
  'git reset',
  'git rm --cached x',
  'git merge main',
  'git pull',
  'git cherry-pick abc',
  'git gc',
  'npx prettier --write .',
  'pnpm exec prettier -w "src/**/*.ts"',
  'prettier --write src/app/not-mine.ts',
  'ng test',
  'pnpm test',
  'ng build',
  'pnpm build',
  'pnpm watch',
  'pnpm clean',
  'npm run clean',
  'rm -rf node_modules',
  'rm -rf .angular/cache',
  'rm -rf *',
  'rm -rf ~',
  'ng cache clean',
  "ckit guard run --shell 'git push'",
  'ckit guard run -- git commit -m x',
  'ckit guard run --label build -- ng build',
  "node /opt/plugins/ckit/bin/ckit guard run --shell 'git push'",
  'ckit serve ensure -- git push',
  "ckit serve ensure --port 4201 --shell 'git commit -m x && ng serve'",
  'vitest',
  'vitest --watch',
  'vitest src/app/a.spec.ts',
  'vite build --watch',
  'rm -rf .next',
  'rm -rf apps/web/.next',
  'rm -rf apps/web/node_modules',
  'arch -arm64 git push',
  'arch -arch x86_64 -d FOO -e BAR=1 git push',
  'caffeinate -is git push',
  'caffeinate -t 60 git push',
  'xcrun git push',
  'xcrun --sdk macosx git push',
  'taskpolicy -c utility git push',
  "sandbox-exec -p '(version 1)(allow default)' git push",
  'script -q /dev/null git push',
  "script -qc 'git push' /dev/null",
  "script -q /dev/null -c 'git push'",
  'script -t 0 /dev/null git -c a.b=c push',
  'gtimeout -k 5 60 git push',
  'gxargs -n1 git add',
  'env -P /opt/homebrew/bin git push',
  "env -S'git push'",
  'xargs -J % git push origin %',
  'xargs -i git push origin {}',
  '=git push',
  '- git push',
  'coproc git push',
  'repeat 2 git push',
  'if [[ -d .git ]] { git push }',
  'if [[ -d .git ]] git push',
  'grm -rf node_modules',
  'trash .git',
  'mv .git ~/.Trash/',
  'mv -f dist ~/.Trash',
];

const ASK = [
  'git fetch',
  'git fetch origin main',
  'pnpm add lodash',
  'npx pnpm add lodash',
  'corepack pnpm install',
  'npm install',
  'yarn',
  'npx ng update @angular/core',
  'ng serve',
  'pnpm start',
  'ng generate component x',
  'ng test --watch=false',
  'pnpm test -- --watch=false',
  'find src -name "*.bak" -delete',
  "ckit guard run --label install --shell 'pnpm add lodash'",
  'ckit herdr apply',
  'ckit herdr off',
  'ckit herdr pane-colors 256',
  'node /opt/kit/bin/ckit herdr off',
  "bash -c 'ckit herdr apply --colors ansi'",
  'ckit queue release',
  'ckit queue release 1a2b3c4d',
  "bash -c 'ckit queue release'",
  `ckit cache clean --plan ${CACHE_PLAN}`,
  `node /opt/kit/bin/ckit cache clean --plan=${CACHE_PLAN}`,
  `bash -c 'ckit cache clean --plan ${CACHE_PLAN}'`,
  "ckit guard run --shell 'ckit herdr off'",
  'ckit serve ensure -- ng serve && ng serve --port 4300',
  "ckit serve ensure --shell 'pnpm add lodash && ng serve'",
  'ckit guard run --label serve -- ng serve',
  'env TERM=dumb ckit herdr apply',
  'vitest run',
  'vite',
  'vite build',
  'next',
  'next dev --webpack',
  'next build',
  'storybook dev',
  'storybook build',
  'bun add lodash',
  'bun install',
  'caffeinate -i npm install',
];

describe('bash policy', () => {
  test('read-only and harmless commands pass', () => {
    for (const command of ALLOW) assert.equal(evaluate(command).decision, null, command);
  });
  test('git writes and repo-wide writes are denied', () => {
    for (const command of DENY) assert.equal(evaluate(command).decision, 'deny', command);
  });
  test('shared-state changes ask first', () => {
    for (const command of ASK) assert.equal(evaluate(command).decision, 'ask', command);
  });
  test('a dev server started on its own is pointed to the shared one', () => {
    for (const command of ['ng serve', 'pnpm start', 'vite', 'next dev', 'storybook dev'])
      assert.match(evaluate(command).reason, /Starts its own .* dev server; .*`ckit serve ensure/);
  });
  test('installs are handed to the install rules and unreadable commands are flagged', () => {
    const [found] = evaluate('npx cowsay hi').installs;
    assert.equal(found.kind, 'runner');
    assert.deepEqual(found.names, ['cowsay']);
    assert.equal(found.cwd, root);
    assert.deepEqual(evaluate('echo "npx cowsay hi"').installs, []);
    assert.equal(evaluate('npm install "left-pad').unparsed, true);
    assert.equal(evaluate('ls').unparsed, false);
  });
  test('prettier --write is limited to files in the session manifest', () => {
    const manifest = ['src/app/mine.ts'];
    assert.equal(evaluate('prettier --write src/app/mine.ts', { manifest }).decision, null);
    assert.equal(evaluate('cd src && prettier --write app/mine.ts', { manifest }).decision, null);
    assert.equal(
      evaluate('prettier --write src/app/mine.ts src/app/b.ts', { manifest }).decision,
      'deny',
    );
  });
});

describe('what a removal would hit', () => {
  test('the shared folders are known by a path through a link as well', () => {
    for (const target of ['node_modules', '.git', '*', 'src/../.angular/cache'])
      assert.equal(evaluate(`rm -rf ${linked}/${target}`).decision, 'deny', target);
    assert.equal(evaluate(`rm -rf ${linked}/src/app/old`).decision, null);
    // The link itself is a file like any other; with a slash, rm on macOS follows it.
    assert.equal(evaluate(`rm ${linked}`).decision, null);
    assert.equal(evaluate(`rm -rf ${linked}/`).decision, 'deny');
  });
  test('and in another spelling, where the disk takes it for the same', { skip: caseful }, () => {
    for (const target of ['.GIT', root.toUpperCase(), path.join(linked, '.Git')])
      assert.equal(evaluate(`rm -rf ${target}`).decision, 'deny', target);
  });
  test('the message names the program that was typed', () => {
    assert.match(evaluate('trash .git').reason, /^trash \.git would break every session/);
    assert.match(evaluate('mv .git ~/.Trash/').reason, /^mv \.git would break every session/);
    assert.equal(evaluate('mv src/app/a.ts ~/.Trash/').decision, null);
    assert.deepEqual(evaluate('trash src/app/a.ts').writes, ['src/app/a.ts']);
  });
});

describe('powershell policy', () => {
  test('git writes and protected deletes are denied', () => {
    for (const command of [
      'git commit -m "x"',
      '& git push',
      'Remove-Item -Recurse -Force node_modules',
    ]) {
      assert.equal(evaluate(command, { dialect: 'powershell' }).decision, 'deny', command);
    }
  });
  test('reads pass', () => {
    for (const command of ['git status', 'Get-ChildItem src']) {
      assert.equal(evaluate(command, { dialect: 'powershell' }).decision, null, command);
    }
  });
});

describe('shell aliases', () => {
  const table = {
    gp: 'git push',
    gst: 'git status',
    g: 'git',
    gcam: 'git commit --all --message',
    gwip: 'git add -A; git commit --no-verify -m wip',
    ls: 'ls --color=tty',
    ni: 'npm install',
    again: 'again and again',
    noisy: 'echo "unterminated',
    gnoisy: 'git commit -m "unterminated',
  };
  const aliases = (name) => table[name];
  const aliased = (command, options) => evaluate(command, { aliases, ...options });

  test('an alias is read as the command it stands for', () => {
    for (const command of [
      'gp',
      'gp origin main',
      'g push',
      'gcam "fix: x"',
      'gwip',
      'cd src && gp',
      'if gp; then echo ok; fi',
      'FOO=1 gp',
      'nohup gp',
    ])
      assert.equal(aliased(command).decision, 'deny', command);
    for (const command of ['gst', 'g status', 'ls -la', 'again', 'gst && g log -1'])
      assert.equal(aliased(command).decision, null, command);
    assert.equal(aliased('ni').decision, 'ask');
    assert.equal(aliased('ni').installs.length, 1);
  });

  test('a quoted or escaped name is the program of that name', () => {
    for (const command of ['\\gp', "'gp'", '"gp" origin'])
      assert.equal(aliased(command).decision, null, command);
  });

  test('an alias that cannot be read is refused when it names git', () => {
    assert.match(aliased('gnoisy').reason, /Could not read the shell alias "gnoisy"/);
    assert.equal(aliased('gnoisy').decision, 'deny');
    assert.equal(aliased('noisy').decision, null);
    assert.equal(aliased('noisy').unparsed, true);
  });

  test('PowerShell has no such aliases, and without a lookup nothing is expanded', () => {
    assert.equal(aliased('gp', { dialect: 'powershell' }).decision, null);
    assert.equal(evaluate('gp').decision, null);
  });

  test('with git allowed an alias is still read for what else it runs', () => {
    assert.equal(aliased('gp', { git: 'allow' }).decision, null);
    assert.equal(aliased('ni', { git: 'allow' }).decision, 'ask');
  });
});

describe('git under working-branches', () => {
  const src = path.join(root, 'src');
  // Records what the shell policy hands to the rules, and answers every call the same way.
  function working(command, { answer = { decision: 'allow', reason: '' }, ...options } = {}) {
    const calls = [];
    const gitRules = (call) => {
      calls.push(call);
      return answer;
    };
    const result = evaluate(command, { git: 'working-branches', gitRules, ...options });
    return { ...result, calls, call: calls.at(-1) };
  }
  const texts = (words) => words.map((word) => word.text);

  test('ckit stage is handed over as the git add it is, in the root of the session', () => {
    const { calls, decision } = working('cd src && ckit stage app/a.ts');
    assert.equal(decision, null);
    assert.deepEqual(calls, [
      {
        sub: 'add',
        args: [],
        dirs: [],
        cwds: [root],
        lost: null,
        unsure: null,
        fed: false,
        env: [],
      },
    ]);
    const asked = working('node /opt/kit/bin/ckit stage', {
      answer: { decision: 'ask', reason: 'git add needs their yes.' },
    });
    assert.deepEqual([asked.decision, asked.reason], ['ask', 'ckit stage needs their yes.']);
    assert.equal(working('ckit stage --dry-run && ckit stage --check').calls.length, 0);
    assert.match(working('ckit stage "$FILES"').reason, /^ckit stage: write the command literally/);
    assert.equal(evaluate('ckit stage', { git: 'allow' }).decision, null);
    for (const command of ['ckit stage', "bash -c 'ckit stage src'", 'ckit stage --with-staged'])
      assert.match(
        evaluate(command).reason,
        /^ckit stage writes to the index, and git is read-only/,
      );
  });

  test('a read never reaches the rules', () => {
    const { calls, decision } = working('git status && git log -1 && git branch -a');
    assert.equal(calls.length, 0);
    assert.equal(decision, null);
  });

  test('a write is handed over with its words and where it runs', () => {
    const { call } = working('git commit -m "fix: login" -- src/app/a.ts');
    assert.equal(call.sub, 'commit');
    assert.deepEqual(texts(call.args), ['-m', 'fix: login', '--', 'src/app/a.ts']);
    assert.deepEqual(
      { ...call, args: null },
      {
        sub: 'commit',
        args: null,
        dirs: [],
        cwds: [root],
        lost: null,
        unsure: null,
        fed: false,
        env: [],
      },
    );
  });

  test('every write of a line is handed over, in order, a fetch included', () => {
    const { calls } = working('git add . && git commit -m x; git fetch origin; git push');
    assert.deepEqual(
      calls.map((call) => call.sub),
      ['add', 'commit', 'fetch', 'push'],
    );
  });

  test('the answer of the rules is the verdict', () => {
    assert.equal(working('git add .').decision, null);
    const asked = working('git add .', { answer: { decision: 'ask', reason: 'why' } });
    assert.deepEqual([asked.decision, asked.reason, asked.consent], ['ask', 'why', true]);
    const refused = working('git add .', { answer: { decision: 'deny', reason: 'no' } });
    assert.deepEqual([refused.decision, refused.reason, refused.consent], ['deny', 'no', false]);
  });

  test('without rules a write is refused as it is under readonly', () => {
    const verdict = evaluate('git add .', { git: 'working-branches' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /git is read-only for Claude/);
    assert.equal(evaluate('git status', { git: 'working-branches' }).decision, null);
  });

  test('a command ckit cannot read is refused before the rules, in words of this mode', () => {
    for (const command of [
      'git $(echo push)',
      'G=git; $G push',
      'git "$FLAG" add .',
      'git --exec-path=/tmp add .',
    ]) {
      const { calls, decision, reason } = working(command);
      assert.equal(decision, 'deny', command);
      assert.equal(calls.length, 0, command);
      assert.match(reason, /hides or changes what git would do/, command);
    }
    assert.match(working('git commit -m "unterminated').reason, /it names git/);
  });

  test('-C values are handed over, and what moves the repository is named', () => {
    assert.deepEqual(working('git -C web -C ../api add .').call.dirs, ['web', '../api']);
    assert.deepEqual(working('git -C ~/w add .').call.dirs, [path.join(os.homedir(), 'w')]);
    assert.deepEqual(working('git -C "~/w" add .').call.dirs, ['~/w']);
    for (const [command, unsure] of [
      ['git -C "$DIR" add .', 'git -C with a directory built from a variable'],
      ['git --git-dir=/x/.git add .', 'option --git-dir'],
      ['git --work-tree /x add .', 'option --work-tree'],
      ['git --namespace=n push', 'option --namespace'],
      ['git --bare add .', 'option --bare'],
      ['sudo git add .', 'sudo'],
      ['doas -u me git add .', 'doas'],
      ['env -i git add .', 'env -i'],
      ['env -C /x git add .', 'env -C'],
      ['env --chdir=/x git add .', 'env --chdir'],
      ['env -P /opt/homebrew/bin git add .', 'env -P'],
      ['arch -c git add .', 'arch -c'],
    ])
      assert.equal(working(command).call.unsure, unsure, command);
    assert.equal(working('git --no-pager -c color.ui=never add .').call.unsure, null);
  });

  test('after `cd x &&` the command runs in x, after `cd x;` in x or where it was', () => {
    for (const [command, cwds] of [
      ['cd src && git add .', [src]],
      ['cd src && ls && git add .', [src]],
      ['cd src && cd app && git add .', [path.join(src, 'app')]],
      ['pushd src && git add .', [src]],
      ['cd src; git add .', [root, src]],
      ['cd src\ngit add .', [root, src]],
      ['cd src || exit 1; git add .', [root, src]],
      ['cd src && ls; git add .', [root, src]],
      ['(cd src && ls); git add .', [root, src]],
      ['cd /tmp && git add .', ['/tmp']],
      ['cd && git add .', [os.homedir()]],
    ])
      assert.deepEqual(working(command).call.cwds, cwds, command);
  });

  test('a cd inside a substitution or an inner shell does not move the line for sure', () => {
    for (const [command, cwds] of [
      ['echo "$(cd src && pwd)" && git add .', [root, src]],
      ['cd src && echo "$(cd app && pwd)" && git add .', [src, path.join(src, 'app')]],
      ['cd src && git commit -m "$(cat msg.txt)"', [src]],
      ["bash -c 'cd src && git add .'", [src]],
      ["bash -c 'cd src && ls'; git add .", [root, src]],
      ['cd src && bash -c "ls; git add ."', [src]],
      ['cd src && eval "cd app" && git add .', [root, src, path.join(src, 'app')]],
    ])
      assert.deepEqual(working(command).call.cwds, cwds, command);
    const [inner, outer] = working('(cd src && git add .); git commit -m x').calls;
    assert.deepEqual(inner.cwds, [src]);
    assert.deepEqual(outer.cwds, [root, src]);
  });

  test('a directory ckit cannot read is reported as lost', () => {
    for (const [command, lost] of [
      ['cd "$DIR" && git add .', 'cd $DIR'],
      ['cd - && git add .', 'cd -'],
      ['cd old new && git add .', 'cd old new'],
      ['cd ~other && git add .', 'cd ~other'],
      ['cd pack* && git add .', 'cd pack*'],
      ['pushd src && popd; git add .', 'popd'],
    ])
      assert.equal(working(command).call.lost, lost, command);
    assert.equal(working('pushd src && git add . && popd').call.lost, null);
  });

  test('what is set for git is handed over: for one command, or for the rest of the line', () => {
    const env = (command, options) => working(command, options).call.env;
    const set = (name, value, dynamic = false) => ({ name, value, dynamic });
    assert.deepEqual(env('GIT_DIR=/x git add .'), [set('GIT_DIR', '/x')]);
    assert.deepEqual(env('GIT_DIR=/x nohup git add .'), [set('GIT_DIR', '/x')]);
    assert.deepEqual(env('env GIT_INDEX_FILE=/x git add .'), [set('GIT_INDEX_FILE', '/x')]);
    assert.deepEqual(env('arch -arm64 -e GIT_DIR=/x git add .'), [set('GIT_DIR', '/x')]);
    assert.deepEqual(env('export GIT_WORK_TREE=/x; git add .'), [set('GIT_WORK_TREE', '/x')]);
    assert.deepEqual(env('GIT_DIR=/x; git add .'), [set('GIT_DIR', '/x')]);
    assert.deepEqual(env('GIT_DIR=/x; export GIT_DIR; git add .'), [
      set('GIT_DIR', '/x'),
      set('GIT_DIR', null, true),
    ]);
    assert.deepEqual(env('declare -x HOME=/tmp/h && git add .'), [set('HOME', '/tmp/h')]);
    assert.deepEqual(env('PATH="/x:$PATH" git add .'), [set('PATH', '/x:$PATH', true)]);
    assert.deepEqual(env('PATH+=:/x git add .'), [set('PATH', ':/x')]);
    assert.deepEqual(env('GIT_AUTHOR_DATE="$(date -R)" git commit -m x'), [
      set('GIT_AUTHOR_DATE', '$(date -R)', true),
    ]);
    assert.deepEqual(env('GIT_DIR=/x ls; git add .'), []);
    assert.deepEqual(env('FOO=1 NODE_ENV=test git add .'), []);
    assert.deepEqual(env("$env:GIT_DIR = 'x'; git add .", { dialect: 'powershell' }), [
      set('GIT_DIR', null, true),
    ]);
  });

  test('arguments from xargs or find are marked', () => {
    assert.equal(working('ls | xargs git add').call.fed, true);
    assert.equal(working('find . -name "*.ts" -exec git add {} +').call.fed, true);
    assert.equal(working('git add .').call.fed, false);
  });

  test('an alias reaches the rules as the git command it stands for', () => {
    const aliases = (name) => ({ g: 'git', gp: 'git push' })[name];
    const { call } = working('gp origin HEAD:main', { aliases });
    assert.equal(call.sub, 'push');
    assert.deepEqual(texts(call.args), ['origin', 'HEAD:main']);
    assert.equal(working('cd src && g add .', { aliases }).call.sub, 'add');
  });
});

describe('write tracking', () => {
  const cases = [
    ['echo x > src/app/b.ts', ['src/app/b.ts']],
    ['mv src/app/a.ts src/app/c.ts', ['src/app/a.ts', 'src/app/c.ts']],
    ["sed -i 's/a/b/' src/app/a.ts", ['src/app/a.ts']],
    ['cd src && touch app/t.ts', ['src/app/t.ts']],
    ['git diff > out.txt', ['out.txt']],
    ['tee -a src/app/log.txt', ['src/app/log.txt']],
    ['rm src/app/old.ts', ['src/app/old.ts']],
    ['cp src/app/a.ts /tmp/x.ts', []],
    ['echo x > /dev/null 2>&1', []],
    // The sed and touch of macOS: a suffix is a word of its own, `-A` takes a time.
    ["sed -i '' 's/a/b/' src/app/a.ts", ['src/app/a.ts']],
    ["sed -i '' -e 's/a/b/' src/app/a.ts", ['src/app/a.ts']],
    ["sed -E -I .bak 's/a/b/' src/app/a.ts", ['src/app/a.ts']],
    ["gsed -i 's/a/b/' src/app/a.ts", ['src/app/a.ts']],
    ['touch -A 0100 src/app/a.ts', ['src/app/a.ts']],
  ];
  for (const [command, expected] of cases) {
    test(command, () => assert.deepEqual(evaluate(command).writes.sort(), [...expected].sort()));
  }
});

describe('toRepoPath', () => {
  test('POSIX paths', () => {
    assert.equal(toRepoPath(path.join(root, 'src/app/x.ts')), 'src/app/x.ts');
    assert.equal(toRepoPath('app/x.ts', { cwd: path.join(root, 'src') }), 'src/app/x.ts');
    assert.equal(toRepoPath('/etc/passwd'), null);
    assert.equal(toRepoPath(path.join(state, 'projects/abc/sessions/s/files.txt')), null);
  });
  test('a path through a link is the file it leads to, also below a folder still to be made', () => {
    assert.equal(toRepoPath(path.join(linked, 'src/app/a.ts')), 'src/app/a.ts');
    assert.equal(toRepoPath(path.join(linked, 'src/new/deep/x.ts')), 'src/new/deep/x.ts');
    assert.equal(toRepoPath('new/x.ts', { cwd: linked }), 'new/x.ts');
    // A link inside the repository is a file of its own.
    fs.symlinkSync('a.ts', path.join(root, 'src/app/link.ts'));
    assert.equal(toRepoPath('src/app/link.ts'), 'src/app/link.ts');
    fs.rmSync(path.join(root, 'src/app/link.ts'));
  });
  test('another spelling of a file is that file, where the disk says so', { skip: caseful }, () => {
    assert.equal(toRepoPath('SRC/App/A.TS'), 'src/app/a.ts');
    assert.equal(toRepoPath('Src/app/New.ts'), 'src/app/New.ts');
    const name = 'Hướng dẫn.md';
    fs.writeFileSync(path.join(root, name.normalize('NFD')), 'x\n');
    for (const form of ['NFC', 'NFD'])
      assert.equal(toRepoPath(name.normalize(form)), name.normalize('NFC'), form);
    fs.rmSync(path.join(root, name));
    // Also once the file is gone, or before it is there: git names files in this form on macOS.
    assert.equal(toRepoPath(name.normalize('NFD')), name.normalize('NFC'));
    // Renamed on the disk alone, a file is still the one git knows by its old name.
    const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    fs.writeFileSync(path.join(root, 'src/app/case.ts'), 'x\n');
    git('add', 'src/app/case.ts');
    fs.renameSync(path.join(root, 'src/app/case.ts'), path.join(root, 'src/app/Case.ts'));
    assert.equal(toRepoPath('src/app/case.ts'), 'src/app/case.ts');
    git('rm', '-qf', '--cached', 'src/app/case.ts');
    assert.equal(toRepoPath('src/app/case.ts'), 'src/app/Case.ts');
    fs.rmSync(path.join(root, 'src/app/Case.ts'));
  });
  test('Windows paths', () => {
    const win = { root: 'C:\\dev\\console', cwd: 'C:\\dev\\console' };
    assert.equal(toRepoPath('c:\\dev\\console\\src\\app\\x.ts', win), 'src/app/x.ts');
    assert.equal(toRepoPath('/c/dev/console/src/x.ts', win), 'src/x.ts');
    assert.equal(toRepoPath('D:\\other\\x.ts', win), null);
  });
});

describe('hook process', () => {
  const sessionId = 'test-session-0001';
  const dir = path.join(SESSIONS_DIR, sessionId);
  const run = (payload, raw, extra = {}) =>
    spawnSync(process.execPath, [hook], {
      input: raw ?? JSON.stringify({ session_id: sessionId, cwd: root, ...payload }),
      env: { ...process.env, ...extra },
      encoding: 'utf8',
    });
  const READONLY = { CLAUDE_KIT_GIT_POLICY: 'readonly' };
  const manifest = () => fs.readFileSync(path.join(dir, 'files.txt'), 'utf8').trim().split('\n');
  const absent = () =>
    fs.readFileSync(path.join(dir, 'base-absent.txt'), 'utf8').trim().split('\n');

  test('prints the marker and prunes stale sessions', () => {
    const stale = path.join(SESSIONS_DIR, 'stale-session-01');
    fs.mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(stale, old, old);
    assert.match(
      run({ hook_event_name: 'SessionStart' }).stdout,
      /session-guard active \(session test-ses\)/,
    );
    assert.equal(fs.existsSync(stale), false);
  });

  test('the first session after an update shows the notice to the user, once', () => {
    const stamp = path.join(state, 'version.json');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(stamp, JSON.stringify({ version: '0.0.1' }));
    const first = JSON.parse(run({ hook_event_name: 'SessionStart' }).stdout);
    assert.match(first.systemMessage, /^ckit updated 0\.0\.1 → \d+\.\d+\.\d+\. What changed: /);
    assert.equal(first.hookSpecificOutput.hookEventName, 'SessionStart');
    const context = first.hookSpecificOutput.additionalContext;
    assert.match(context, /^session-guard active \(session test-ses\)\n/);
    assert.ok(context.endsWith(first.systemMessage), context);
    assert.match(run({ hook_event_name: 'SessionStart' }).stdout, /^session-guard active/);
    assert.notEqual(JSON.parse(fs.readFileSync(stamp, 'utf8')).version, '0.0.1');
  });

  test('keeps the first baseline and logs successful edits', () => {
    const file = path.join(root, 'src/app/a.ts');
    const edit = (event) =>
      run({ hook_event_name: event, tool_name: 'Edit', tool_input: { file_path: file } });
    edit('PreToolUse');
    fs.writeFileSync(file, 'export const a = 2;\n');
    edit('PostToolUse');
    edit('PreToolUse');
    assert.equal(
      fs.readFileSync(path.join(dir, 'base/src/app/a.ts'), 'utf8'),
      'export const a = 1;\n',
    );
    assert.deepEqual(manifest(), ['src/app/a.ts']);
  });

  test('records new files and shell writes', () => {
    run({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(root, 'src/app/new.ts') },
    });
    const shell = { tool_name: 'Bash', tool_input: { command: 'echo x > src/app/b.ts' } };
    assert.equal(run({ hook_event_name: 'PreToolUse', ...shell }).stdout, '');
    run({ hook_event_name: 'PostToolUseFailure', ...shell });
    assert.ok(absent().includes('src/app/new.ts') && absent().includes('src/app/b.ts'));
    assert.ok(manifest().includes('src/app/b.ts'));
  });

  test('with nothing configured the mode is working-branches', () => {
    const unset = { CLAUDE_KIT_GIT_POLICY: '' };
    const start = run({ hook_event_name: 'SessionStart' }, undefined, unset).stdout;
    assert.match(start, /^session-guard active \(session test-ses\)\nGit policy \(ckit\):\n/);
    assert.match(start, /\n- Protected branches here: main, master, develop, /);
    // No message of the user was seen and nothing is committed yet: a prompt or a refusal.
    const commit = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m "fix: x"' },
    };
    const answer = JSON.parse(run(commit, undefined, unset).stdout).hookSpecificOutput;
    assert.match(answer.permissionDecision, /^(ask|deny)$/);
    assert.doesNotMatch(answer.permissionDecisionReason, /git is read-only for Claude/);
  });

  test('under readonly a git write is denied with a JSON decision', () => {
    const commit = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git -C . commit -m x' },
    };
    const answer = JSON.parse(run(commit, undefined, READONLY).stdout).hookSpecificOutput;
    assert.equal(answer.permissionDecision, 'deny');
    assert.match(answer.permissionDecisionReason, /git is read-only for Claude in this repo/);
    // The rules of working-branches are stated only where they apply.
    const start = run({ hook_event_name: 'SessionStart' }, undefined, READONLY).stdout;
    assert.doesNotMatch(start, /Git policy \(ckit\)/);
  });

  test("shell calls and skills' inline commands are blocked when the hook cannot start", () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
    const wired = (event) =>
      hooks[event].flatMap(({ matcher, hooks: list }) =>
        list
          .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/session-guard.mjs')))
          .map(({ onFailure = 'continue' }) => [matcher, onFailure]),
      );
    assert.deepEqual(wired('PreToolUse'), [
      ['Bash|PowerShell', 'block'],
      // Edits are not blocked: a guard that is broken has to stay repairable from the session.
      ['Edit|Write|MultiEdit|NotebookEdit', 'continue'],
    ]);
    assert.deepEqual(wired('PreSkillShellCommand'), [['Bash|PowerShell', 'block']]);
  });

  test('both ends of a turn reach the guard, which answers before the turn goes on', () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'));
    for (const event of ['UserPromptSubmit', 'Stop', 'StopFailure']) {
      const wired = hooks[event]
        .flatMap(({ hooks: list }) => list)
        .filter(({ args }) => args.some((arg) => arg.endsWith('/hooks/session-guard.mjs')));
      assert.equal(wired.length, 1, event);
      // In the background the note on the user's message could come after the first git command.
      assert.equal(wired[0].async, undefined, event);
      // A guard that fails here must neither swallow the user's message nor keep a turn open.
      assert.equal(wired[0].onFailure, undefined, event);
      assert.ok(wired[0].timeout <= 5, event);
    }
  });

  test('ignores outside files, bad session ids and invalid input', () => {
    run({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: '/tmp/elsewhere.ts' },
    });
    assert.ok(!manifest().includes('/tmp/elsewhere.ts'));
    run({
      hook_event_name: 'PreToolUse',
      session_id: '../escape',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/app/a.ts') },
    });
    assert.equal(fs.existsSync(path.join(SESSIONS_DIR, '..', 'escape')), false);
    assert.equal(run(null, 'not json').stdout, '');
  });

  test('SessionStart exports PATH and the root through CLAUDE_ENV_FILE', () => {
    const envFile = path.join(root, 'env.sh');
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, cwd: root }),
      env: { ...process.env, CLAUDE_ENV_FILE: envFile },
      encoding: 'utf8',
    });
    const text = fs.readFileSync(envFile, 'utf8');
    assert.match(text, /export PATH='[^']*\/bin':"\$PATH"/);
    assert.match(text, /:"\$PATH":'[^']*\/installs\/toolbox\/node_modules\/\.bin'\n/);
    assert.match(text, new RegExp(`export CLAUDE_KIT_ROOT='${root}'`));
  });

  test('with the clones looked after, the shell of a new process follows where it stands', () => {
    const envFile = path.join(root, 'env-follow.sh');
    const clones = path.join(root, 'clones.json');
    fs.writeFileSync(clones, JSON.stringify({ policy: { otherCheckouts: 'clones' } }));
    const shells = path.join(state, 'shells');
    const note = path.join(shells, `${process.pid}.json`);
    const gone = path.join(shells, '4200004.json');
    fs.mkdirSync(shells, { recursive: true });
    fs.writeFileSync(gone, JSON.stringify({ follows: true }));
    // One session start of the Claude process this test stands in for, and what its shell gets.
    const begin = (source, config) => {
      fs.rmSync(envFile, { force: true });
      const input = { hook_event_name: 'SessionStart', session_id: sessionId, cwd: root, source };
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify(input),
        env: {
          ...process.env,
          CLAUDE_ENV_FILE: envFile,
          CLAUDE_PID: String(process.pid),
          CLAUDE_KIT_CONFIG: config,
        },
        encoding: 'utf8',
      });
      return fs.readFileSync(envFile, 'utf8');
    };
    const FOLLOWS = new RegExp(
      `^unset CLAUDE_KIT_ROOT\\nexport CLAUDE_KIT_SESSION_ROOT='${root}'$`,
      'm',
    );
    const PINNED = new RegExp(`^export CLAUDE_KIT_ROOT='${root}'$`, 'm');
    const first = begin('startup', clones);
    assert.match(first, FOLLOWS);
    assert.doesNotMatch(first, PINNED);
    assert.match(first, /export PATH='[^']*\/bin':"\$PATH"/);
    assert.equal(JSON.parse(fs.readFileSync(note, 'utf8')).follows, true);
    // The note of a process that is gone goes with it.
    assert.equal(fs.existsSync(gone), false);
    // The shell of a running process keeps its way, whatever the setting says by then.
    assert.match(begin('clear', ''), FOLLOWS);
    assert.match(begin('compact', ''), FOLLOWS);
    assert.match(begin('resume', ''), FOLLOWS);
    // A new process reads the setting again, and without it nothing is noted.
    assert.match(begin('startup', ''), PINNED);
    assert.equal(fs.existsSync(note), false);
    assert.match(begin('clear', clones), FOLLOWS);
    fs.rmSync(note, { force: true });
  });

  test('policy.git allow in the project config lifts the git block', () => {
    const file = path.join(
      process.env.CLAUDE_KIT_CONFIG_DIR,
      'projects',
      `${projectHash(root)}.json`,
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ policy: { git: 'allow' } }));
    try {
      const commit = run({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m x' },
      });
      assert.equal(commit.stdout, '');
      assert.match(run({ hook_event_name: 'SessionStart' }).stdout, /git writes allowed/);
    } finally {
      fs.rmSync(file);
    }
  });

  test('policy.git in the config the repository shares decides as well', async () => {
    const { REPOS_DIR, sharedConfigFile } = await import('../src/lib/repository.mjs');
    const commit = () =>
      run({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m x' },
      }).stdout;
    const share = (git) =>
      fs.writeFileSync(sharedConfigFile(root), JSON.stringify({ policy: { git } }));
    fs.mkdirSync(REPOS_DIR, { recursive: true });
    try {
      share('allow');
      assert.equal(commit(), '');
      share('readonly');
      const answer = JSON.parse(commit()).hookSpecificOutput;
      assert.equal(answer.permissionDecision, 'deny');
      assert.match(answer.permissionDecisionReason, /git is read-only for Claude in this repo/);
    } finally {
      fs.rmSync(REPOS_DIR, { recursive: true });
    }
  });

  test('under readonly, git commands outside a git repository are only observed', () => {
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-plain-')));
    const env = { ...process.env, ...READONLY, CLAUDE_KIT_ROOT: plain };
    const call = (payload) =>
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify({ session_id: sessionId, cwd: plain, ...payload }),
        env,
        encoding: 'utf8',
      }).stdout;
    try {
      assert.match(
        call({ hook_event_name: 'SessionStart' }),
        /session-guard: not a git repository, git policy is off/,
      );
      const commit = call({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m x' },
      });
      assert.equal(commit, '');
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('git under working-branches, through the hook', () => {
  const sessionId = 'test-session-0003';
  const flow = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-flow-')));
  const claude = path.join(flow, '.claude-config');
  const env = {
    ...process.env,
    CLAUDE_KIT_ROOT: flow,
    CLAUDE_KIT_GIT_POLICY: 'working-branches',
    CLAUDE_CONFIG_DIR: claude,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => {
    const done = spawnSync('git', ['-C', flow, ...args], { env, encoding: 'utf8' });
    assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`);
  };
  // A repository with one commit on `main`, a working branch checked out, and two shell aliases.
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(flow, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(flow, '.gitignore'), '.claude-config\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feat/work');
  fs.mkdirSync(path.join(claude, 'shell-snapshots'), { recursive: true });
  fs.writeFileSync(
    path.join(claude, 'shell-snapshots', 'snapshot-zsh-1700000000000-abc123.sh'),
    "alias -- gp='git push'\nalias -- gst='git status'\n",
  );
  after(() => fs.rmSync(flow, { recursive: true, force: true }));

  const send = (payload) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        session_id: sessionId,
        cwd: flow,
        permission_mode: 'default',
        ...payload,
      }),
      env,
      encoding: 'utf8',
    });
  const shell = (command, extra = {}) => {
    const { stdout } = send({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      ...extra,
    });
    const answer = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
    return {
      decision: answer?.permissionDecision ?? null,
      reason: answer?.permissionDecisionReason ?? '',
    };
  };
  const say = (prompt, extra = {}) =>
    send({ hook_event_name: 'UserPromptSubmit', prompt, ...extra });
  const quiet = (done) => assert.deepEqual([done.status, done.stdout], [0, '']);

  test('the session start states the rules and the names protected here', () => {
    const { stdout } = send({ hook_event_name: 'SessionStart', source: 'startup' });
    assert.match(stdout, /^session-guard active \(session test-ses\)\nGit policy \(ckit\):\n/);
    assert.match(stdout, /\n- Protected branches here: main, master, develop, [^\n]*\.\n$/);
  });

  test('a git write asks until the user asks for git, and again once the turn is over', () => {
    const before = shell('git add a.txt');
    assert.equal(before.decision, 'ask');
    assert.match(before.reason, /prompt hook is not loaded yet/);
    quiet(say('please commit this'));
    assert.equal(shell('git add a.txt').decision, null);
    assert.equal(shell('git add a.txt && git commit -m "fix: a"').decision, null);
    quiet(send({ hook_event_name: 'Stop' }));
    const after = shell('git add a.txt');
    assert.equal(after.decision, 'ask');
    assert.match(after.reason, /did not ask for a git operation, so git add needs their yes/);
    quiet(say('đẩy lên giúp tôi'));
    assert.equal(shell('git add a.txt').decision, null);
    quiet(send({ hook_event_name: 'StopFailure' }));
    assert.equal(shell('git add a.txt').decision, 'ask');
  });

  test('ckit stage asks as a git add does, and a subagent may not run it', () => {
    quiet(send({ hook_event_name: 'Stop' }));
    const unasked = shell('ckit stage');
    assert.equal(unasked.decision, 'ask');
    assert.match(unasked.reason, /did not ask for a git operation, so ckit stage needs their yes/);
    assert.equal(shell('ckit stage --dry-run').decision, null);
    assert.equal(shell('ckit stage --check').decision, null);
    quiet(say('commit your part please'));
    assert.equal(shell('ckit stage').decision, null);
    assert.equal(shell('ckit stage a.txt && git commit -m "fix: a"').decision, null);
    const agent = shell('ckit stage', { agent_id: 'agent-1' });
    assert.equal(agent.decision, 'deny');
    assert.match(
      agent.reason,
      /^ckit stage writes to a repository, and a subagent may not do that/,
    );
    quiet(send({ hook_event_name: 'Stop' }));
  });

  test('a message that rules git out, or that a program wrote, is no request', () => {
    quiet(say('fix the typo, but do not commit yet'));
    assert.equal(shell('git add a.txt').decision, 'ask');
    quiet(say('commit it'));
    quiet(say('<task-notification>the agent is done</task-notification>'));
    assert.equal(shell('git add a.txt').decision, null);
    quiet(send({ hook_event_name: 'Stop' }));
    quiet(say('<task-notification>ready to commit and push</task-notification>'));
    assert.equal(shell('git add a.txt').decision, 'ask');
  });

  test('a request counts only in the turn of its own message', () => {
    quiet(say('commit it', { prompt_id: 'prompt-1' }));
    assert.equal(shell('git add a.txt', { prompt_id: 'prompt-1' }).decision, null);
    // That turn ends without a Stop (an interrupt), then a finished job starts the next one.
    quiet(say('<task-notification>tests passed</task-notification>', { prompt_id: 'prompt-2' }));
    const later = shell('git add a.txt', { prompt_id: 'prompt-2' });
    assert.equal(later.decision, 'ask');
    assert.match(later.reason, /did not ask for a git operation, so git add needs their yes/);
    assert.equal(shell('git add a.txt').decision, 'ask');
    assert.equal(shell('git add a.txt', { prompt_id: 'prompt-1' }).decision, null);
  });

  test('a read is never asked about, a risky write always is', () => {
    quiet(send({ hook_event_name: 'Stop' }));
    assert.equal(shell('git status && git log -1 --oneline').decision, null);
    quiet(say('commit and push'));
    const forced = shell('git push --force origin feat/work');
    assert.equal(forced.decision, 'ask');
    assert.doesNotMatch(forced.reason, /did not ask/);
  });

  test('a protected branch is refused, whoever asked', () => {
    quiet(say('push this to main'));
    for (const command of [
      'git push origin HEAD:main',
      'git branch -f main HEAD',
      'gp . HEAD:main',
    ]) {
      const verdict = shell(command);
      assert.equal(verdict.decision, 'deny', command);
      assert.match(verdict.reason, /protected branch "main"/, command);
    }
    assert.equal(shell('gst').decision, null);
  });

  test('where nobody can be asked a prompt becomes a refusal', () => {
    quiet(send({ hook_event_name: 'Stop' }));
    for (const mode of ['bypassPermissions', 'dontAsk']) {
      const verdict = shell('git add a.txt', { permission_mode: mode });
      assert.equal(verdict.decision, 'deny', mode);
      assert.match(verdict.reason, new RegExp(`permission mode \\(${mode}\\) cannot ask the user`));
    }
    const inline = shell('git add a.txt', { hook_event_name: 'PreSkillShellCommand' });
    assert.equal(inline.decision, 'deny');
    assert.match(inline.reason, /inline command of a skill/);
    quiet(say('commit'));
    assert.equal(shell('git add a.txt', { permission_mode: 'bypassPermissions' }).decision, null);
  });

  test("a subagent may not write, and its prompt is not the user's", () => {
    quiet(send({ hook_event_name: 'Stop' }));
    quiet(say('commit everything', { agent_id: 'agent-0001' }));
    assert.equal(shell('git add a.txt').decision, 'ask');
    quiet(say('commit'));
    const verdict = shell('git add a.txt', { agent_id: 'agent-0001' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /a subagent may not do that/);
    quiet(send({ hook_event_name: 'Stop', agent_id: 'agent-0001' }));
    assert.equal(shell('git add a.txt').decision, null);
  });

  test('a new or resumed session forgets the request, a compaction keeps it', () => {
    quiet(say('commit'));
    send({ hook_event_name: 'SessionStart', source: 'compact' });
    assert.equal(shell('git add a.txt').decision, null);
    send({ hook_event_name: 'SessionStart', source: 'resume' });
    assert.equal(shell('git add a.txt').decision, 'ask');
  });

  test('policy.gitRequestWords adds words of the user', () => {
    const file = path.join(
      process.env.CLAUDE_KIT_CONFIG_DIR,
      'projects',
      `${projectHash(flow)}.json`,
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ policy: { gitRequestWords: ['ship'] } }));
    try {
      quiet(send({ hook_event_name: 'Stop' }));
      quiet(say('/ship'));
      assert.equal(shell('git add a.txt').decision, null);
    } finally {
      fs.rmSync(file);
    }
    quiet(say('/ship'));
    assert.equal(shell('git add a.txt').decision, 'ask');
  });

  const transcriptOf = (id) => path.join(claude, 'projects', '-flow', `${id}.jsonl`);
  // What Claude Code adds to a call: the turn it belongs to and where the transcript is.
  const turn = (promptId, id = sessionId) => ({
    session_id: id,
    prompt_id: promptId,
    transcript_path: transcriptOf(id),
  });
  // The turn `first` began with "fix the footer"; `records` is what its transcript holds since.
  const working = (first, records) => {
    quiet(say('fix the footer', turn(first)));
    const begun = [typed(first, 'fix the footer'), toolResult(first)];
    writeTranscript(transcriptOf(sessionId), [...begun, ...records]);
  };

  test('a message typed while Claude works asks for git, until the turn is over', () => {
    working('p1', []);
    assert.equal(shell('git add a.txt', turn('p1')).decision, 'ask');
    working('p1', [queued('p2', 'làm xong tự commit')]);
    assert.equal(shell('git add a.txt', turn('p2')).decision, null);
    assert.equal(shell('git add a.txt && git commit -m "fix: a"', turn('p2')).decision, null);
    quiet(send({ hook_event_name: 'Stop', ...turn('p2') }));
    const after = shell('git add a.txt', turn('p2'));
    assert.equal(after.decision, 'ask');
    assert.match(after.reason, /did not ask for a git operation/);
  });

  test('the prompt hook, called again in a running turn, adds to what it was asked for', () => {
    quiet(say('fix the footer', turn('p3')));
    quiet(say('commit when done', turn('p3')));
    quiet(say('and the header too', turn('p3')));
    assert.equal(shell('git add a.txt', turn('p3')).decision, null);
    quiet(say('do not commit after all', turn('p3')));
    assert.equal(shell('git add a.txt', turn('p3')).decision, 'ask');
  });

  test('a turn that a finished job starts is not asked for git by the turn before', () => {
    quiet(say('commit this', turn('p4')));
    writeTranscript(transcriptOf(sessionId), [typed('p4', 'commit this'), notified('p5')]);
    const later = shell('git add a.txt', turn('p5'));
    assert.equal(later.decision, 'ask');
    assert.match(later.reason, /did not ask for a git operation, so git add needs their yes/);
  });

  test('the turn is followed at an edit too, a plan outside the repository included', () => {
    working('p6', [queued('p7', 'commit when done')]);
    const plan = { file_path: path.join(os.tmpdir(), 'ckit-plan-outside.md') };
    const write = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: plan };
    quiet(send({ ...write, ...turn('p7') }));
    // The edit noted the turn: this call names no transcript.
    assert.equal(shell('git add a.txt', { prompt_id: 'p7' }).decision, null);
  });

  test('a subagent does not follow the turn of the user', () => {
    working('p8', [queued('p9', 'commit when done')]);
    const mark = path.join(state, 'projects', projectHash(flow), 'sessions', sessionId);
    const before = fs.readFileSync(path.join(mark, 'git-request.json'), 'utf8');
    const verdict = shell('git add a.txt', { ...turn('p9'), agent_id: 'agent-0001' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /a subagent may not do that/);
    assert.equal(fs.readFileSync(path.join(mark, 'git-request.json'), 'utf8'), before);
  });

  // The session that made a plan asked for git with it; the approval ended its turn unstopped.
  const planned = (id) => {
    const prompt = 'plan the footer, then commit and push';
    quiet(say(prompt, turn('po', id)));
    writeTranscript(transcriptOf(id), [typed('po', prompt), toolResult('po'), interrupted('po')]);
  };
  // A session after a clear: its start hook ran, then its transcript began with `head`.
  const cleared = (id, head) => {
    send({ hook_event_name: 'SessionStart', source: 'clear', session_id: id });
    writeTranscript(transcriptOf(id), [...head, toolResult(null)]);
    return { session_id: id, transcript_path: transcriptOf(id) };
  };

  test('a plan approved with a clear takes its request into the session that carries it out', () => {
    planned('flow-plan-0001');
    const call = cleared('flow-work-0001', planHead('flow-plan-0001'));
    assert.equal(shell('git add a.txt', call).decision, null);
    assert.equal(shell('git push origin HEAD:main', call).decision, 'deny');
    quiet(send({ hook_event_name: 'Stop', ...call }));
    const after = shell('git add a.txt', call);
    assert.equal(after.decision, 'ask');
    assert.match(after.reason, /did not ask for a git operation/);
  });

  test('a clear by hand takes nothing over, nor does a session resumed before its plan', () => {
    planned('flow-plan-0002');
    const byHand = cleared('flow-work-0002', clearHead('flow-plan-0002'));
    const verdict = shell('git add a.txt', byHand);
    assert.equal(verdict.decision, 'ask');
    assert.match(verdict.reason, /did not ask for a git operation/);
    const resumed = cleared('flow-work-0003', planHead('flow-plan-0002'));
    send({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'flow-work-0003' });
    assert.equal(shell('git add a.txt', resumed).decision, 'ask');
  });

  test('a commit is judged by what it says and by what it holds', () => {
    // Put together at run time: the repository's own check reads this file too.
    const key = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
    const credit = `Co-Authored-By: Claude <${['noreply', 'anthropic.com'].join('@')}>`;
    const judged = (command, extra = {}, attended = '1') => {
      const { stdout } = spawnSync(process.execPath, [hook], {
        input: JSON.stringify({
          session_id: sessionId,
          cwd: flow,
          permission_mode: 'default',
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command },
          ...extra,
        }),
        env: { ...env, CLAUDE_CODE_SESSION_ATTENDED: attended },
        encoding: 'utf8',
      });
      const answer = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
      return [answer?.permissionDecision ?? null, answer?.permissionDecisionReason ?? ''];
    };
    const start = send({ hook_event_name: 'SessionStart', source: 'startup' }).stdout;
    assert.match(start, /\n- A commit message is `type\(scope\): subject` \(feat, fix, chore, /);
    assert.match(start, /\n- Before a commit or a push, read the change for what must not leave/);
    assert.match(start, /\n- Protected branches here: [^\n]*\.\n$/);
    quiet(say('commit this please'));
    const fine = 'git commit -m "fix: a"';
    assert.deepEqual(judged(fine), [null, '']);
    const [formed, why] = judged('git commit -m "update a"');
    assert.equal(formed, 'deny');
    assert.match(why, /^The subject "update a" does not have the form commit messages take here/);
    const [credited, line] = judged(`git commit -m "fix: a" -m "${credit}"`);
    assert.equal(credited, 'deny');
    assert.match(line, /^The message credits an AI agent \("Co-Authored-By: Claude </);
    fs.writeFileSync(path.join(flow, 'key.txt'), `id = "${key}"\n`);
    git('add', 'key.txt');
    try {
      const [asked, list] = judged(fine);
      assert.equal(asked, 'ask');
      assert.match(list, /\n {2}key\.txt:1 {2}AWS access key\n/);
      assert.doesNotMatch(list, new RegExp(key));
      const [silent, mode] = judged(fine, { permission_mode: 'dontAsk' });
      assert.equal(silent, 'deny');
      assert.match(mode, /key\.txt:1[\s\S]*The current permission mode \(dontAsk\) cannot ask/);
      const [headless, nobody] = judged(fine, {}, '0');
      assert.equal(headless, 'deny');
      assert.match(nobody, /key\.txt:1[\s\S]*this session runs without one \(headless\)/);
    } finally {
      git('rm', '-q', '--cached', 'key.txt');
      fs.rmSync(path.join(flow, 'key.txt'));
    }
    assert.deepEqual(judged(fine), [null, '']);
    quiet(send({ hook_event_name: 'Stop' }));
  });

  test('outside a repository a git write is left alone, an unknown git command is not', () => {
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-plain-')));
    const outside = (payload) =>
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify({ session_id: sessionId, cwd: plain, ...payload }),
        env: { ...env, CLAUDE_KIT_ROOT: plain },
        encoding: 'utf8',
      }).stdout;
    const bash = (command) =>
      outside({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
    try {
      assert.match(outside({ hook_event_name: 'SessionStart' }), /not a git repository/);
      assert.equal(bash('git commit -m x'), '');
      assert.match(bash('git config --global user.name x'), /"permissionDecision":"deny"/);
      assert.match(bash(`git -C ${flow} push origin HEAD:main`), /protected branch \\"main\\"/);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('install consent', () => {
  const sessionId = 'test-session-0002';
  const installs = path.join(state, 'installs');
  const machine = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-home-')));
  const env = {
    ...process.env,
    CLAUDE_KIT_INSTALL_POLICY: '',
    // Where these tests name git, they mean the mode that refuses every git write.
    CLAUDE_KIT_GIT_POLICY: 'readonly',
    HOME: machine,
    npm_config_cache: path.join(machine, 'npm-cache'),
    npm_config_prefix: path.join(machine, 'npm-prefix'),
  };
  after(() => fs.rmSync(machine, { recursive: true, force: true }));

  const call = (payload, vars = {}) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: sessionId, cwd: root, ...payload }),
      env: { ...env, ...vars },
      encoding: 'utf8',
    }).stdout;
  const bash = (command, { event = 'PreToolUse', id, mode, vars } = {}) => {
    const out = call(
      {
        hook_event_name: event,
        tool_name: 'Bash',
        tool_use_id: id,
        permission_mode: mode,
        tool_input: { command },
      },
      vars,
    );
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  const read = (kind) =>
    fs.existsSync(path.join(installs, kind))
      ? fs
          .readdirSync(path.join(installs, kind))
          .map((file) => JSON.parse(fs.readFileSync(path.join(installs, kind, file), 'utf8')))
      : [];

  test('a download that stays asks, and is recorded only once the command ran', () => {
    const command = 'npx ckit-absent-tool-one hello';
    const asked = bash(command, { id: 'toolu_stays_01' });
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(
      asked.permissionDecisionReason,
      /^STAYS on this machine: `npx ckit-absent-tool-one` downloads ckit-absent-tool-one/,
    );
    assert.deepEqual(read('notes'), []);
    bash(command, { event: 'PostToolUse', id: 'toolu_stays_01' });
    const [note] = read('notes');
    assert.deepEqual(note.names, ['ckit-absent-tool-one']);
    assert.equal(note.session, sessionId);
    assert.deepEqual(read('pending'), []);
  });

  test('once npx has its copy the same command runs without a prompt', () => {
    const copy = path.join(env.npm_config_cache, '_npx', '0123456789abcdef');
    fs.mkdirSync(path.join(copy, 'node_modules/ckit-absent-tool-one'), { recursive: true });
    fs.writeFileSync(
      path.join(copy, 'package.json'),
      JSON.stringify({ _npx: { packages: ['ckit-absent-tool-one'] } }),
    );
    fs.writeFileSync(
      path.join(copy, 'node_modules/ckit-absent-tool-one/package.json'),
      JSON.stringify({ name: 'ckit-absent-tool-one', version: '1.0.0' }),
    );
    assert.equal(bash('npx ckit-absent-tool-one hello'), null);
    assert.equal(bash('npx ckit-absent-tool-one@2.0.0 hello').permissionDecision, 'ask');
  });

  test('a prompt the user declines leaves no record', () => {
    const asked = bash('pip install ckit-absent-python-pkg', { id: 'toolu_declined_01' });
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(asked.permissionDecisionReason, /^STAYS on this machine/);
    assert.ok(fs.existsSync(path.join(installs, 'pending', 'toolu_declined_01.json')));
    assert.ok(!read('notes').some((note) => note.names.includes('ckit-absent-python-pkg')));
  });

  test('a permission mode that cannot ask turns the prompt into a refusal', () => {
    for (const mode of ['bypassPermissions', 'dontAsk']) {
      const refused = bash('npx ckit-absent-tool-two hi', { mode, id: `toolu_${mode}` });
      assert.equal(refused.permissionDecision, 'deny', mode);
      assert.match(refused.permissionDecisionReason, /cannot ask for it/);
      assert.match(refused.permissionDecisionReason, /! <command>/);
    }
    assert.ok(!read('pending').some((item) => /ckit-absent-tool-two/.test(JSON.stringify(item))));
    assert.equal(
      bash('npx ckit-absent-tool-two hi', { mode: 'acceptEdits' }).permissionDecision,
      'ask',
    );
  });

  test('a temporary install goes through ckit and has to say why', () => {
    const byHand = bash('npm i --no-save left-pad');
    assert.equal(byHand.permissionDecision, 'deny');
    assert.match(byHand.permissionDecisionReason, /ckit installs add --project left-pad --why/);
    const asked = bash(
      'ckit installs add ckit-absent-tool-three --why "the coverage report needs it"',
    );
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(
      asked.permissionDecisionReason,
      /^TEMPORARY install: ckit-absent-tool-three\. Why: "the coverage report needs it"\./,
    );
    const silent = bash('ckit installs add ckit-absent-tool-three');
    assert.equal(silent.permissionDecision, 'deny');
    assert.match(silent.permissionDecisionReason, /say why/);
    assert.equal(
      bash('PKG=x; ckit installs add "$PKG" --why "needed for one run"').permissionDecision,
      'deny',
    );
    assert.equal(bash('ckit installs remove'), null);
    assert.equal(bash('ckit installs list'), null);
  });

  test('what is already on the machine is used without a prompt', () => {
    const bin = path.join(root, 'node_modules/.bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'ckit-fixture-tool'), '');
    try {
      assert.equal(bash('npx ckit-fixture-tool --check .'), null);
      assert.equal(bash('npx --no-install ckit-absent-tool-four'), null);
      assert.equal(bash('echo "npm install -g ckit-absent-tool-four"'), null);
      assert.equal(bash('npm install --help'), null);
    } finally {
      fs.rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
    }
  });

  test('the note Claude wrote for the command is quoted in the prompt', () => {
    const out = call({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: {
        command: 'sudo apt-get install -y ckit-absent-system-pkg',
        description: 'Install the PDF renderer the export test shells out to',
      },
    });
    const { permissionDecision, permissionDecisionReason } = JSON.parse(out).hookSpecificOutput;
    assert.equal(permissionDecision, 'ask');
    assert.match(
      permissionDecisionReason,
      /^STAYS on this machine: system package ckit-absent-system-pkg/,
    );
    assert.match(
      permissionDecisionReason,
      /Claude's note: "Install the PDF renderer the export test shells out to"$/,
    );
  });

  test('a command that cannot be read asks when it looks like an install', () => {
    const asked = bash('npm install "left-pad');
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(asked.permissionDecisionReason, /could not be read/);
    assert.equal(bash('npm install "left-pad', { mode: 'dontAsk' }).permissionDecision, 'deny');
    assert.equal(bash('echo "unterminated'), null);
  });

  test("a skill's inline command is judged like a Bash call, and refused where it would ask", () => {
    const inline = (command, options) =>
      bash(command, { event: 'PreSkillShellCommand', ...options });
    const push = inline('git push');
    assert.equal(push.hookEventName, 'PreSkillShellCommand');
    assert.equal(push.permissionDecision, 'deny');
    assert.match(push.permissionDecisionReason, /^Blocked \(git push\)/);
    assert.doesNotMatch(push.permissionDecisionReason, /inline command of a skill/);
    const install = inline('npx ckit-absent-tool-seven hi', { id: 'toolu_inline_01' });
    assert.equal(install.permissionDecision, 'deny');
    assert.match(
      install.permissionDecisionReason,
      /^STAYS on this machine: .*\n.*inline command of a skill.*run it with the Bash tool/s,
    );
    assert.ok(!fs.existsSync(path.join(installs, 'pending', 'toolu_inline_01.json')));
    assert.equal(inline('ckit herdr apply').permissionDecision, 'deny');
    for (const command of ['git status --short', 'ckit installs list', 'ckit map'])
      assert.equal(inline(command), null, command);
    assert.equal(bash('git push').hookEventName, 'PreToolUse');
  });

  test('a guard that fails still asks before an install', () => {
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-broken-'));
    fs.writeFileSync(path.join(broken, 'installs'), '');
    const vars = { CLAUDE_KIT_STATE_DIR: broken };
    try {
      const asked = bash('npx ckit-absent-tool-six hi', { id: 'toolu_broken_01', vars });
      assert.equal(asked.permissionDecision, 'ask');
      assert.match(
        asked.permissionDecisionReason,
        /^session-guard failed \(.+\) and this command looks like it installs something/,
      );
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  });

  test('a herdr profile change asks, is refused where nobody can be asked, and survives a failing guard', () => {
    const asked = bash('ckit herdr apply');
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(
      asked.permissionDecisionReason,
      /^herdr profile: this writes ckit's herdr settings/,
    );
    assert.match(
      bash('ckit herdr pane-colors 256').permissionDecisionReason,
      /^herdr pane colors:/,
    );
    for (const command of ['ckit herdr', 'ckit herdr status', 'ckit herdr decline'])
      assert.equal(bash(command), null, command);
    const refused = bash('ckit herdr off', { mode: 'bypassPermissions' });
    assert.equal(refused.permissionDecision, 'deny');
    assert.match(
      refused.permissionDecisionReason,
      /^herdr profile: this puts back.*\n.*cannot ask the user/s,
    );
    const allow = { CLAUDE_KIT_INSTALL_POLICY: 'allow' };
    assert.equal(bash('ckit herdr apply', { vars: allow }).permissionDecision, 'ask');
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-broken-'));
    fs.writeFileSync(path.join(broken, 'installs'), '');
    const vars = { CLAUDE_KIT_STATE_DIR: broken };
    try {
      assert.equal(bash('ckit herdr apply', { vars }).permissionDecision, 'ask');
      assert.equal(bash('ckit herdr off', { vars, mode: 'dontAsk' }).permissionDecision, 'deny');
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  });

  test('letting a session pass in the queue asks, is refused where nobody can be asked, and survives a failing guard', () => {
    const asked = bash('ckit queue release');
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(asked.permissionDecisionReason, /^session queue: this takes a session out/);
    for (const command of ['ckit queue', 'ckit queue status', 'ckit queue status --json'])
      assert.equal(bash(command), null, command);
    const refused = bash('ckit queue release 1a2b3c4d', { mode: 'bypassPermissions' });
    assert.equal(refused.permissionDecision, 'deny');
    assert.match(
      refused.permissionDecisionReason,
      /^session queue: this takes a session out.*\n.*cannot ask the user/s,
    );
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-broken-'));
    fs.writeFileSync(path.join(broken, 'installs'), '');
    const vars = { CLAUDE_KIT_STATE_DIR: broken };
    try {
      assert.equal(bash('ckit queue release', { vars }).permissionDecision, 'ask');
      assert.equal(
        bash('ckit queue release', { vars, mode: 'dontAsk' }).permissionDecision,
        'deny',
      );
      assert.equal(bash('ckit queue status', { vars }), null);
      // A stage asks where git writes are judged by the rules, whatever state the guard is in.
      const rules = { ...vars, CLAUDE_KIT_GIT_POLICY: 'working-branches' };
      assert.equal(bash('ckit stage', { vars: rules }).permissionDecision, 'ask');
      const nobody = bash('ckit stage', { vars: rules, mode: 'dontAsk' });
      assert.equal(nobody.permissionDecision, 'deny');
      assert.equal(bash('ckit stage --dry-run', { vars: rules }), null);
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  });

  test('removing leftovers asks with the numbers of the list, notes the question, and survives a failing guard', () => {
    const remove = `ckit cache clean --plan ${CACHE_PLAN}`;
    const note = path.join(state, 'cache', 'asked', `${CACHE_PLAN}.json`);
    const asked = bash(remove);
    assert.equal(asked.permissionDecision, 'ask');
    assert.match(
      asked.permissionDecisionReason,
      /^cache clean: plan abc123-0a1b2c deletes 2 leftover items \(6K\) from this machine for good: 2 MCP logs \(6K\)\./,
    );
    const written = JSON.parse(fs.readFileSync(note, 'utf8'));
    assert.deepEqual([written.plan, written.session], [CACHE_PLAN, sessionId]);
    assert.match(written.sha256, /^[0-9a-f]{64}$/);
    fs.rmSync(note);
    for (const command of ['ckit cache', 'ckit cache clean', 'ckit cache clean --older 3 --list'])
      assert.equal(bash(command), null, command);
    const refused = bash(remove, { mode: 'bypassPermissions' });
    assert.equal(refused.permissionDecision, 'deny');
    assert.match(
      refused.permissionDecisionReason,
      /^cache clean: plan abc123-0a1b2c deletes.*\n.*cannot ask the user/s,
    );
    // In auto mode Claude Code answers a hook's question by itself, so nobody would be asked.
    const auto = bash(remove, { mode: 'auto' });
    assert.equal(auto.permissionDecision, 'deny');
    assert.match(
      auto.permissionDecisionReason,
      /^cache clean: plan abc123-0a1b2c deletes.*\nIn the permission mode auto Claude Code answers this question by itself/s,
    );
    assert.equal(fs.existsSync(note), false, 'a refusal leaves no note');
    assert.equal(bash(remove, { mode: 'acceptEdits' }).permissionDecision, 'ask');
    fs.rmSync(note);
    assert.deepEqual([evaluate(remove).final, evaluate('ckit queue release').final], [true, false]);
    assert.equal(bash('ckit queue release', { mode: 'auto' }).permissionDecision, 'ask');
    assert.equal(bash(`${remove} --yes`).permissionDecision, 'deny');
    assert.equal(bash('ckit cache clean --plan "$PLAN"').permissionDecision, 'deny');
    const inline = bash(remove, { event: 'PreSkillShellCommand' });
    assert.equal(inline.permissionDecision, 'deny');
    assert.match(inline.permissionDecisionReason, /inline command of a skill/);
    assert.equal(fs.existsSync(note), false, 'only a question leaves a note');
    // A state folder in which the guard cannot note the file this line writes, so it fails.
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'session-guard-broken-'));
    fs.writeFileSync(path.join(broken, 'projects'), '');
    writeCachePlan(broken);
    const vars = { CLAUDE_KIT_STATE_DIR: broken };
    const writing = `${remove} > src/app/receipt.txt`;
    try {
      const fallback = bash(writing, { vars });
      assert.equal(fallback.permissionDecision, 'ask');
      assert.match(
        fallback.permissionDecisionReason,
        /^session-guard failed \(.+\) and this command looks like it deletes leftovers/,
      );
      assert.equal(fs.existsSync(path.join(broken, 'cache', 'asked')), false);
      for (const mode of ['dontAsk', 'auto'])
        assert.equal(bash(writing, { vars, mode }).permissionDecision, 'deny', mode);
      assert.equal(bash('ckit cache clean > src/app/list.txt', { vars }), null);
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  });

  test('policy.installs allow switches the install rules off', () => {
    const vars = { CLAUDE_KIT_INSTALL_POLICY: 'allow' };
    assert.equal(bash('npx ckit-absent-tool-five hi', { vars }), null);
    assert.equal(bash('npm i --no-save left-pad', { vars }).permissionDecision, 'ask');
    const install = bash('npm install', { vars });
    assert.equal(install.permissionDecision, 'ask');
    assert.match(install.permissionDecisionReason, /lockfile shared by every session/);
    assert.equal(bash('git push', { vars }).permissionDecision, 'deny');
    assert.match(
      call({ hook_event_name: 'SessionStart' }, vars),
      /installs are not checked \(policy\.installs\)/,
    );
    assert.doesNotMatch(call({ hook_event_name: 'SessionStart' }), /installs are not checked/);
  });
});
