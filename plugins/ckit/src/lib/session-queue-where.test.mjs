// Run: node --test src/lib/session-queue-where.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

// The home is the folder above the checkout, so `~/repo` and `~/other` are spellings to read.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-where-')));
const root = path.join(base, 'repo');
const other = path.join(base, 'other');
const scratch = path.join(base, 'scratch');
const nested = path.join(root, 'trees', 'fix');
for (const dir of [path.join(root, 'src'), nested, path.join(other, 'src'), scratch])
  fs.mkdirSync(dir, { recursive: true });
for (const repo of [root, other, nested]) spawnSync('git', ['-C', repo, 'init', '-q']);
fs.symlinkSync(root, path.join(base, 'link'));

// ckit reads its root and its state directory once, when its modules load.
process.env.HOME = base;
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
delete process.env.CDPATH;
const { gitLooks } = await import('./session-queue-lookup.mjs');
const { ckitReports, whyHere, worksElsewhere } = await import('./session-queue-where.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const also = (program, args) => program === 'git' && gitLooks(args);
const why = (line, cwd = root) => whyHere(line, { cwd, also });
// Every line that is not as expected, so one run names them all.
const wrong = (lines, expected) =>
  lines.filter((line) => (why(line) === null) !== expected).map((line) => `${why(line)}: ${line}`);

describe('a line that works away from this checkout', () => {
  test('a `cd` into a folder that exists takes the line there, whatever joins the commands', () => {
    const lines = [
      `cd ${other} && npm test`,
      `cd ${other} && npm test 2>&1 | tail -20; echo done`,
      `cd ${other}; git add -A; git commit -F ${scratch}/msg.txt`,
      `cd ${other}\nnpm run build`,
      `cd ~/other && make`,
      `(cd ${other} && npm test)`,
      `cd ${other} && x=$(node -p 1) && echo $x`,
      `cd ${other} && npm install`,
      `cd ${other} && npx prettier --write $(git diff --name-only)`,
      `cd ${other} || exit 1; npm test`,
      `cd ${other} && cd src && make; make test`,
    ];
    assert.deepEqual(wrong(lines, true), []);
  });

  test('a name set on the line is read where the line uses it', () => {
    const lines = [
      `V=${other}; cd $V; make`,
      `V=${other}; cd "$V/src"; make`,
      `V=${other}; cd \${V}; make`,
      `export V=${other}; cd "$V" && make`,
      `set -e\nS=${scratch}; cd ${other}; P=src/app\ngit diff --cached -- $P > "$S/a.patch"\ngit apply --cached "$S/a.patch"`,
      `C=${other}; git -C "$C" apply --cached ${scratch}/a.patch`,
      `OWN="a.ts b.ts"; cd ${other}; git add -- $OWN && git apply --cached ${scratch}/a.patch`,
      `F=(src/a.ts src/b.ts); cd ${other} && npx prettier --write "\${F[@]}"`,
      `cd ${other} && R=$PWD; F=(); for f in $(git diff --name-only); do F+=("$R/$f"); done; npx prettier --write "\${F[@]}"`,
      `cd ${other} && C=$PWD && F=($C/src/a.ts) && CLAUDE_KIT_ROOT=$C ckit verify --files "\${F[@]}"`,
    ];
    assert.deepEqual(wrong(lines, true), []);
  });

  test('a script fed to an interpreter there, a git call sent there, a checkout below this one', () => {
    const script = "import subprocess\nsubprocess.run(['git', 'apply', '--cached', 'a.patch'])";
    const lines = [
      `cd ${other} && S=${scratch} && python3 -I - <<'EOF'\n${script}\nEOF`,
      `git -C ${other} switch -c feat/x`,
      `git -C ../other pull`,
      `cd trees/fix && git rebase main`,
      `cd ${other} && make && cd ${root} && git status --short`,
    ];
    assert.deepEqual(wrong(lines, true), []);
    assert.equal(why('npm test', other), null);
  });

  test('a `cd` behind a command that may fail holds for the rest of that chain', () => {
    assert.equal(why(`git fetch && cd ${other} && make`), null);
    assert.equal(why(`mkdir -p ${scratch}/out && cd ${other} && make`), null);
    assert.equal(why(`git fetch && cd ${other} && make; make test`), 'here');
    assert.equal(why(`if test -d ${other}; then cd ${other} && make; fi`), null);
    assert.equal(why(`if test -d ${other}; then cd ${other} && make; fi; make`), 'here');
    // One that may fail anywhere in the chain leaves the `cd` open, not only the one before it.
    assert.equal(why(`test -d x && V=1 && cd ${other}; make`), 'here');
    // A name set in such a chain is known inside it and unknown behind it.
    assert.equal(why(`git fetch && V=${other} && cd $V && make`), null);
    assert.equal(why(`git fetch && V=${other}; cd $V && make`), 'here');
  });

  test('ckit there: a guarded job, or a command with the root set to that checkout', () => {
    const lines = [
      `cd ${other} && ckit guard run -- npm test`,
      `cd ${other} && CLAUDE_KIT_ROOT=$PWD ckit guard run --label karma -- npx ng test`,
      `cd ${other} && CLAUDE_KIT_ROOT=$PWD ckit verify`,
      `cd ${other} && S=$PWD/src && FILES=($S/a.ts $S/b.ts) && CLAUDE_KIT_ROOT=$PWD ckit verify --files "\${FILES[@]}"`,
      `cd ${other} && export CLAUDE_KIT_ROOT=$PWD && ckit verify`,
      `cd ${other} && export CLAUDE_KIT_ROOT=$PWD; ckit draft put 2>&1 | head -40`,
      `cd ${other} && CLAUDE_KIT_ROOT=$PWD ckit draft put --dry-run`,
    ];
    assert.deepEqual(wrong(lines, true), []);
  });

  test('a command here that writes only to a place away from here', () => {
    const lines = [
      `cp -rn ${scratch}/a ${other}/src/`,
      `S=${scratch}; mkdir -p $S/out && cp src/a.ts $S/out/`,
      `S=${scratch}; git diff > $S/a.patch`,
      `git status --short > ${scratch}/status.txt; wc -l ${scratch}/status.txt`,
    ];
    assert.deepEqual(wrong(lines, true), []);
  });
});

describe('a line that works here', () => {
  test('a `cd` that cannot be read, may not run, or leads into this checkout', () => {
    const lines = [
      'cd "$DIR" && npm test',
      'V=$(mktemp -d); cd $V; make',
      'cd -; make',
      `pushd ${other}; make; popd`,
      `test -d x && cd ${other}; npm test`,
      `cd ${base}/missing; npm test`,
      `cd ${other} || true; npm test`,
      `(cd ${other} && make); npm test`,
      `f() { cd ${other}; }; npm test`,
      `cd ${other} && x=$(cd ${root} && npm run gen)`,
      `cd ${other} && make && cd ${root} && npm test`,
      `cd ${base}/link && npm test`,
      `cd ${base} && rm -rf repo/src`,
      `cd ${other} && eval "$CMD"`,
      `for d in ${other}; do cd $d; done; npm test`,
      `V=${other}; V+=/src; read V; cd $V; make`,
      `V=$(cd ${other} && pwd); cd "$V" && make`,
      `! cd ${other} && make`,
    ];
    assert.deepEqual(wrong(lines, false), []);
  });

  test('a command away from here that writes, or points, into this checkout', () => {
    const body = `require('fs').writeFileSync('${root}/src/a.ts', '')`;
    const lines = [
      `cd ${other} && echo x > ${root}/src/out.txt`,
      `R=${root}; cd ${other} && make > $R/log.txt`,
      `cd ${other} && git -C ${root} checkout main`,
      `cd ${other} && GIT_DIR=${root}/.git git reset --hard`,
      `cd ${other} && make -C ${root}`,
      `cd ${other} && npm --prefix ~/repo run build`,
      `cd ${other} && cp src/a.ts ../repo/src/a.ts`,
      `cd ${other} && node - <<'EOF'\n${body}\nEOF`,
    ];
    assert.deepEqual(wrong(lines, false), []);
    // A name that may hold a path of this checkout counts like the path.
    const held = [
      `R=$(pwd); cd ${other} && cp a.ts $R/src/`,
      `R=$(git rev-parse --show-toplevel); cd ${other} && make > "$R/log.txt"`,
      `cd ${other} && rm -rf $CLAUDE_KIT_ROOT/src`,
      `F=(${root}/src/a.ts); cd ${other} && rm "\${F[@]}"`,
      `OWN="a.ts ${root}/src/b.ts"; cd ${other} && rm $OWN`,
      `cd ${other} && rm ../repo/src/*.ts`,
      `git ls-files | while read -r f; do (cd ${other} && rm "$f"); done`,
    ];
    assert.deepEqual(wrong(held, false), []);
    // A checkout below this one is not this one.
    assert.equal(why(`cd ${other} && cp a.ts ${nested}/a.ts`), null);
  });

  test('ckit works on the root of the session unless the line sets another', () => {
    const lines = [
      `cd ${other} && ckit verify`,
      `cd ${other} && ckit draft put`,
      `cd ${other} && CLAUDE_KIT_ROOT=$PWD bash -c 'ckit draft put'`,
      `cd ${other} && CLAUDE_KIT_ROOT=$PWD ckit draft put; ckit draft put`,
      `cd ${other} && CLAUDE_KIT_ROOT=${root} ckit installs add x`,
      'ckit guard run -- npm test',
    ];
    assert.deepEqual(wrong(lines, false), []);
  });

  test('ckit commands that only report', () => {
    const reports = ['', '--help', '--version', 'queue', 'queue release fix-a', 'guard status'];
    for (const line of [...reports, 'verify --help', 'verify --files a.ts -h', 'leaks --staged'])
      assert.equal(ckitReports(line.split(' ').filter(Boolean)), true, line);
    const works = ['verify', 'guard run -- npm test --help', 'guard release --help', 'stage'];
    for (const line of [...works, 'installs add x --help', 'verify -- -h'])
      assert.equal(ckitReports(line.split(' ')), false, line);
  });

  test('a command here that is no lookup, and a line that cannot be read', () => {
    const lines = [
      'npm test',
      `S=${scratch} && python3 $S/tool.py`,
      `cp ${scratch}/a src/a.ts`,
      `mv src/a.ts ${other}/`,
      `cp -t ${root}/src ${scratch}/a ${scratch}/b`,
      'git diff > "$OUT/a.patch"',
      "'unterminated",
      '',
    ];
    assert.deepEqual(wrong(lines, false), []);
  });

  test('says in a word why the line counts as work here', () => {
    assert.equal(why('npm test'), 'here');
    assert.equal(why(`cd ${other} && git -C ${root} checkout main`), 'git');
    assert.equal(why(`cd ${other} && make -C ${root}`), 'names a path here');
    assert.equal(worksElsewhere(`cd ${other} && make`, { cwd: root, also }), true);
  });
});

describe('a line judged for another clone', () => {
  test('the names of the shell stand for where the session started', () => {
    const url = new URL('./session-queue-where.mjs', import.meta.url).href;
    const code = `const { whyHere } = await import(${JSON.stringify(url)});
      const lines = JSON.parse(process.argv[1]);
      console.log(JSON.stringify(lines.map((line) => whyHere(line, { cwd: ${JSON.stringify(root)} }))));`;
    const lines = ['rm -rf $CLAUDE_KIT_ROOT/src', `cd ${other} && rm -rf src`, 'make'];
    const read = (from) => {
      const env = { ...process.env, CLAUDE_KIT_ROOT: other, CLAUDE_KIT_AWAY_FROM: from };
      const args = ['--input-type=module', '-e', code, JSON.stringify(lines)];
      return JSON.parse(spawnSync(process.execPath, args, { encoding: 'utf8', env }).stdout);
    };
    // Asked for `other`: the first line and the last work where the session started.
    assert.deepEqual(read(root), [null, 'here', null]);
    assert.deepEqual(read('')[0], 'names a path here');
  });
});

describe('ckit on a line, by how the shell of the session finds its root', () => {
  const url = new URL('./session-queue-where.mjs', import.meta.url).href;
  const code = `const { whyHere } = await import(${JSON.stringify(url)});
    const lines = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(lines.map((line) => whyHere(line, { cwd: ${JSON.stringify(root)} }))));`;
  const PID = 4_200_001;
  const lines = [
    'ckit verify',
    `cd ${other} && ckit verify`,
    `cd ${other}/src && ckit draft put`,
    `cd ${scratch} && ckit verify`,
    `cd ${other} && CLAUDE_KIT_ROOT=${root} ckit verify`,
    `cd ${other} && CLAUDE_KIT_ROOT=$PWD ckit verify`,
    `CLAUDE_KIT_ROOT=${other} ckit verify`,
    `cd ${other} && ckit guard run -- npm test`,
    `cd ${other} && rm -rf $CLAUDE_KIT_SESSION_ROOT/src`,
  ];
  // `at` is the root of the hook, `from` where the session started when that is another clone.
  const read = ({ at = root, from = '', follows }) => {
    const note = path.join(base, 'state', 'shells', `${PID}.json`);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({ follows }));
    const env = { ...process.env, CLAUDE_KIT_ROOT: at, CLAUDE_KIT_AWAY_FROM: from };
    const args = ['--input-type=module', '-e', code, JSON.stringify(lines)];
    const run = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...env, CLAUDE_PID: String(PID) },
    });
    return JSON.parse(run.stdout);
  };
  const HERE = 'ckit';

  test('a shell that follows: ckit works in the checkout the line stands in', () => {
    assert.deepEqual(read({ follows: true }), [
      HERE,
      null,
      null,
      HERE,
      HERE,
      null,
      null,
      null,
      'names a path here',
    ]);
  });

  test('a shell with a pinned root: ckit works where the session started, as before', () => {
    assert.deepEqual(read({ follows: false }).slice(0, 8), [
      HERE,
      HERE,
      HERE,
      HERE,
      HERE,
      null,
      HERE,
      null,
    ]);
  });

  test('judged for the other clone: the lines that run ckit there, by the same rule', () => {
    const there = { at: other, from: root };
    assert.deepEqual(read({ ...there, follows: true }).slice(0, 8), [
      null,
      HERE,
      HERE,
      null,
      null,
      HERE,
      HERE,
      HERE,
    ]);
    assert.deepEqual(read({ ...there, follows: false }).slice(0, 8), [
      null,
      null,
      null,
      null,
      null,
      HERE,
      HERE,
      HERE,
    ]);
  });
});
