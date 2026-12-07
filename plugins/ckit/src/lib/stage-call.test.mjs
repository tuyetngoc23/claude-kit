// Run: node --test src/lib/stage-call.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ROOT } from './root.mjs';
import { STAGE_CHANGE, stageCall, stageVerdict } from './stage-call.mjs';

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
