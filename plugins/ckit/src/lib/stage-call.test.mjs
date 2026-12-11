// Run: node --test src/lib/stage-call.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

// `repo` is where a session starts, `clone` another checkout it works in.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-stage-call-')));
const home = path.join(base, 'repo');
const clone = path.join(base, 'clone');
const scratch = path.join(base, 'scratch');
for (const dir of [path.join(home, 'src'), path.join(clone, 'src'), scratch])
  fs.mkdirSync(dir, { recursive: true });
for (const dir of [home, clone]) spawnSync('git', ['init', '-q', dir]);
// The notes of the machine about the shells of its sessions stay out of these tests.
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
const { ROOT } = await import('./root.mjs');
const { STAGE_CHANGE, stageCall, stageVerdict } = await import('./stage-call.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const words = (...texts) => texts.map((text) => ({ text }));
const ALLOW = { decision: 'allow', reason: '' };
// What the shell policy knows about a line, with rules that answer every git write the same.
function state(answer = ALLOW, extra = {}) {
  const calls = [];
  const gitRules = (call) => {
    calls.push(call);
    return answer;
  };
  return { git: 'working-branches', gitRules, env: [], scoped: [], calls, ...extra };
}
const verdict = (texts, given = state()) => stageVerdict(stageCall(words(...texts)), given);

describe('stageCall', () => {
  test('reads the files and the options', () => {
    const call = stageCall(words('src/a.ts', '--with-staged', 'src', '--no-check'));
    assert.deepEqual(call.files, ['src/a.ts', 'src']);
    assert.deepEqual([call.withStaged, call.noCheck], [true, true]);
    assert.deepEqual([call.dryRun, call.check, call.help], [undefined, undefined, undefined]);
    assert.equal(call.session, null);
    assert.equal(stageCall(words('--dry-run')).dryRun, true);
    assert.equal(stageCall(words('--check')).check, true);
    assert.equal(stageCall(words('-h')).help, true);
  });

  test('after -- every word is a file, and --session takes the next word', () => {
    assert.deepEqual(stageCall(words('--', '--odd.ts', '-x')).files, ['--odd.ts', '-x']);
    const call = stageCall(words('--session', 'aaaaaaaa-0000', 'src/a.ts'));
    assert.deepEqual([call.session, call.files], ['aaaaaaaa-0000', ['src/a.ts']]);
    assert.equal(stageCall(words('--session')).session, '');
  });

  test('an option it does not know and a word built from a variable are marked', () => {
    assert.equal(stageCall(words('--all', '--force')).unknown, '--all');
    const call = stageCall([{ text: '$FILES', dynamic: true }]);
    assert.deepEqual([call.dynamic, call.files], [true, ['$FILES']]);
  });
});

describe('stageVerdict', () => {
  test('a call that writes nothing needs no consent and asks no rule', () => {
    for (const texts of [['--dry-run'], ['--check'], ['src/a.ts', '--dry-run'], ['--help']]) {
      const given = state({ decision: 'deny', reason: 'no' });
      assert.equal(verdict(texts, given), null, texts.join(' '));
      assert.equal(given.calls.length, 0);
    }
    // The command itself refuses an option it does not know.
    assert.equal(verdict(['--force'], state({ decision: 'deny', reason: 'no' })), null);
  });

  test('it is judged as `git add` in the root of the session', () => {
    const given = state(ALLOW, { env: [{ name: 'GIT_DIR' }], scoped: [{ name: 'X' }] });
    assert.equal(verdict(['src/a.ts'], given), null);
    assert.deepEqual(given.calls, [
      {
        sub: 'add',
        args: [],
        dirs: [],
        cwds: [ROOT],
        lost: null,
        unsure: null,
        fed: false,
        env: [{ name: 'GIT_DIR' }, { name: 'X' }],
      },
    ]);
  });

  test('what the rules say about the add is said about the stage', () => {
    const asked = verdict(
      [],
      state({ decision: 'ask', reason: 'the turn did not ask, so git add needs their yes.' }),
    );
    assert.deepEqual(asked, {
      decision: 'ask',
      reason: 'the turn did not ask, so ckit stage needs their yes.',
    });
    const refused = verdict([], state({ decision: 'deny', reason: 'git add writes, no.' }));
    assert.deepEqual(refused, { decision: 'deny', reason: 'ckit stage writes, no.' });
  });

  test('a variable in the call is refused, and the stage of another session asks', () => {
    const dynamic = stageVerdict(stageCall([{ text: '$FILES', dynamic: true }]), state());
    assert.equal(dynamic.decision, 'deny');
    assert.match(dynamic.reason, /^ckit stage: write the command literally/);
    const other = verdict(['--session', 'bbbbbbbb-0000-4000-8000-000000000002']);
    assert.equal(other.decision, 'ask');
    assert.match(other.reason, /^ckit stage --session stages the changes of the session it names/);
  });

  test('the git mode of the repository decides first', () => {
    assert.equal(verdict([], state(ALLOW, { git: 'allow', gitRules: null })), null);
    const readonly = verdict([], state(ALLOW, { git: 'readonly' }));
    assert.equal(readonly.decision, 'deny');
    assert.match(readonly.reason, /^ckit stage writes to the index, and git is read-only/);
    // Without the rules a write is refused, as a git write is.
    assert.equal(verdict([], state(ALLOW, { gitRules: null })).decision, 'deny');
    assert.equal(stageVerdict(stageCall([])).decision, 'deny');
  });
});

describe('STAGE_CHANGE', () => {
  test('finds a stage that writes, however ckit is called', () => {
    for (const line of [
      'ckit stage',
      'ckit stage src/a.ts --with-staged',
      'node /opt/kit/bin/ckit stage',
      '"/opt/my kit/bin/ckit" stage',
      "bash -c 'ckit stage' && git commit -m x",
      'ckit stage --dry-run; ckit stage',
    ])
      assert.ok(STAGE_CHANGE.test(line), line);
  });

  test('leaves a look and other commands alone', () => {
    for (const line of [
      'ckit stage --dry-run',
      'ckit stage src --check',
      'ckit stage --help',
      'ckit queue',
      'cat plugins/ckit/src/cli/stage.mjs',
      'ckit verify # before the stage',
    ])
      assert.ok(!STAGE_CHANGE.test(line), line);
  });
});

describe('where ckit stage is judged', () => {
  const url = new URL('./stage-call.mjs', import.meta.url).href;
  // Every case is a line as the policy knows it: its words and the folders it stands in.
  const code = `const { stageCall, stageVerdict } = await import(${JSON.stringify(url)});
    const answers = JSON.parse(process.argv[1]).map(({ words = ['ckit', 'stage'], dirs, lost }) => {
      const calls = [];
      const gitRules = (call) => (calls.push(call), { decision: 'allow', reason: '' });
      const argv = words.map((text) => ({ text, dynamic: text.includes('$') }));
      const state = { git: 'working-branches', gitRules, env: [], scoped: [], argv, places: dirs, lost };
      const verdict = stageVerdict(stageCall([]), state);
      const [call] = calls;
      return { cwds: call?.cwds ?? null, lost: call?.lost ?? null, said: verdict?.decision ?? null, reason: verdict?.reason ?? '' };
    });
    console.log(JSON.stringify(answers));`;
  const PID = 4_200_002;
  // `at` is the root of the hook, `from` where the session started when the hook judges the
  // call for another clone, `follows` what the session start noted about the shell.
  const judge = (cases, { at = home, from = '', follows = false } = {}) => {
    const note = path.join(base, 'state', 'shells', `${PID}.json`);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({ follows }));
    const env = { ...process.env, HOME: base, CLAUDE_KIT_ROOT: at, CLAUDE_KIT_AWAY_FROM: from };
    const args = ['--input-type=module', '-e', code, JSON.stringify(cases)];
    const run = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...env, CLAUDE_PID: String(PID) },
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const inClone = path.join(clone, 'src');
  const prefix = (value) => [`CLAUDE_KIT_ROOT=${value}`, 'ckit', 'stage'];

  test('a shell with a pinned root: where the session started, whatever the line says', () => {
    const answers = judge([
      { dirs: [home] },
      { dirs: [inClone] },
      { words: prefix(clone), dirs: [home] },
    ]);
    assert.deepEqual(
      answers.map((answer) => answer.cwds),
      [[home], [home], [home]],
    );
  });

  test('a shell that follows: the checkout the line stands in, or the root the line sets', () => {
    const cases = [
      { dirs: [home] },
      { dirs: [inClone] },
      { dirs: [scratch] },
      { dirs: [home, inClone] },
      { words: prefix(clone), dirs: [home] },
      { words: prefix('$PWD'), dirs: [inClone] },
      { words: ['env', 'CLAUDE_KIT_ROOT=~/clone', 'ckit', 'stage'], dirs: [home] },
      { words: prefix('${HOME}/clone/src'), dirs: [home] },
    ];
    const answers = judge(cases, { follows: true });
    assert.deepEqual(
      answers.map((answer) => answer.cwds),
      [[home], [clone], [home], [home, clone], [clone], [clone], [clone], [clone]],
    );
    assert.deepEqual(
      answers.map((answer) => answer.said),
      cases.map(() => null),
    );
  });

  test('a shell that follows: a folder the line lost, and a root nobody can read', () => {
    const [lost, unread] = judge(
      [
        { dirs: [inClone], lost: 'cd $WHERE' },
        { words: prefix('$WHERE'), dirs: [home] },
      ],
      { follows: true },
    );
    assert.deepEqual([lost.cwds, lost.lost], [[clone], 'cd $WHERE']);
    assert.deepEqual([unread.cwds, unread.said], [null, 'deny']);
    assert.match(
      unread.reason,
      /^ckit stage: ckit cannot tell which checkout CLAUDE_KIT_ROOT names/,
    );
  });

  test('judged for another clone: only a call that runs in that clone', () => {
    const cases = [
      { dirs: [home] },
      { dirs: [inClone] },
      { dirs: [home, inClone] },
      { words: prefix('$PWD'), dirs: [inClone] },
      { words: prefix(home), dirs: [inClone] },
      { words: prefix('$WHERE'), dirs: [inClone] },
    ];
    const cwds = (options) =>
      judge(cases, { at: clone, from: home, ...options }).map((answer) => answer.cwds);
    assert.deepEqual(cwds({ follows: true }), [null, [clone], [clone], [clone], null, null]);
    // With a pinned root only a line that sets the clone as its root runs there.
    assert.deepEqual(cwds({ follows: false }), [null, null, null, [clone], null, null]);
    const said = judge(cases, { at: clone, from: home, follows: true }).map(
      (answer) => answer.said,
    );
    assert.deepEqual(
      said,
      cases.map(() => null),
    );
  });
});
