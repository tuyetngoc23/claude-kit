// Run: node --test src/lib/git-options.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { knowsCommand, parseCall } from './git-options.mjs';
import { parseShell } from './shell.mjs';

// The words after `git <sub>` of a command line, as the guard's own shell reader gives them.
// A command inside `$(…)` comes first in that list, so the line itself is the last entry.
function call(line) {
  const [, sub, ...args] = parseShell(line).at(-1).argv;
  return parseCall(sub.text, args);
}
const texts = (words) => words.map((word) => word.text);
const value = (parsed, name) => texts(parsed.values.get(name) ?? []);

describe('parseCall', () => {
  test('flags, values and positionals are told apart', () => {
    const parsed = call('git push --force-with-lease -u origin feat/one');
    assert.equal(parsed.problem, null);
    assert.deepEqual([...parsed.flags].sort(), ['force-with-lease', 'set-upstream']);
    assert.deepEqual(texts(parsed.positionals), ['origin', 'feat/one']);
  });

  test('a value is taken from the next word or from after the equals sign', () => {
    assert.deepEqual(value(call('git push -o ci.skip origin'), 'push-option'), ['ci.skip']);
    assert.deepEqual(value(call('git push --push-option=ci.skip origin'), 'push-option'), [
      'ci.skip',
    ]);
    assert.deepEqual(value(call('git push --repo fork'), 'repo'), ['fork']);
    assert.deepEqual(texts(call('git push --repo fork').positionals), []);
  });

  test('a repeated option keeps every value', () => {
    assert.deepEqual(value(call('git commit -m one -m two'), 'message'), ['one', 'two']);
  });

  test('a bundle of short options is split, the last one taking the value', () => {
    const parsed = call('git commit -am "fix it" -- src/a.ts');
    assert.deepEqual([...parsed.flags].sort(), ['all', 'message']);
    assert.deepEqual(value(parsed, 'message'), ['fix it']);
    assert.deepEqual(texts(parsed.paths), ['src/a.ts']);
    assert.equal(parsed.dashed, true);
    assert.deepEqual([...call('git push -fu origin feat/one').flags].sort(), [
      'force',
      'set-upstream',
    ]);
    assert.deepEqual([...call('git clean -fdx').flags].sort(), ['d', 'force', 'x']);
  });

  test('a value glued to its short option is read', () => {
    assert.deepEqual(value(call('git commit -uno -m x'), 'untracked-files'), ['no']);
    assert.deepEqual(value(call('git commit -mfix'), 'message'), ['fix']);
    assert.deepEqual(value(call('git apply -p1 fix.patch'), 'p'), ['1']);
  });

  test('an option whose value is optional does not take the next word', () => {
    const parsed = call('git push --force-with-lease origin feat/one');
    assert.deepEqual(texts(parsed.positionals), ['origin', 'feat/one']);
    assert.deepEqual(value(call('git pull --rebase=merges'), 'rebase'), ['merges']);
    assert.deepEqual(texts(call('git pull --rebase origin').positionals), ['origin']);
    assert.deepEqual(texts(call('git switch -c new --track origin/new').positionals), [
      'origin/new',
    ]);
    assert.deepEqual(texts(call('git commit -S -m x').positionals), []);
  });

  test('an option that needs a value takes the next word, as git does', () => {
    const push = call('git push --recurse-submodules check origin main');
    assert.deepEqual(value(push, 'recurse-submodules'), ['check']);
    assert.deepEqual(texts(push.positionals), ['origin', 'main']);
    const rebase = call('git rebase --empty drop --onto main HEAD~2 feat/one');
    assert.deepEqual(value(rebase, 'empty'), ['drop']);
    assert.deepEqual(texts(rebase.positionals), ['HEAD~2', 'feat/one']);
  });

  test('the same letter means what that command says', () => {
    assert.ok(call('git commit -n -m x').flags.has('no-verify'));
    assert.ok(call('git add -n .').flags.has('dry-run'));
    assert.ok(call('git fetch -n').flags.has('no-tags'));
    assert.ok(call('git pull -n').flags.has('no-stat'));
    assert.ok(call('git cherry-pick -n abc1234').flags.has('no-commit'));
    assert.ok(call('git switch -c new').flags.has('create'));
    assert.ok(call('git branch -c old new').flags.has('copy'));
  });

  test('a lone dash is a positional, and words after -- are paths', () => {
    assert.deepEqual(texts(call('git switch -').positionals), ['-']);
    const parsed = call('git checkout main -- -f');
    assert.deepEqual(texts(parsed.positionals), ['main']);
    assert.deepEqual(texts(parsed.paths), ['-f']);
    assert.equal(parsed.flags.has('force'), false);
  });

  test('dynamic words keep their mark', () => {
    const parsed = call('git push origin "$BRANCH"');
    assert.equal(parsed.positionals[1].dynamic, true);
    assert.equal(call('git commit -m "$(date)"').values.get('message')[0].dynamic, true);
    assert.equal(call('git push --repo="$R"').values.get('repo')[0].dynamic, true);
  });
});

describe('what parseCall refuses to read', () => {
  const problem = (line) => call(line).problem;

  test('an option that is not in the table of its command', () => {
    assert.match(problem('git push --no-such-thing'), /does not read option --no-such-thing/);
    assert.match(problem('git commit -Z'), /does not read option -Z/);
    assert.match(problem('git branch -vz name'), /does not read option -z/);
  });

  test('an abbreviated long option, which git would accept', () => {
    assert.match(problem('git push --forc origin feat/one'), /--forc .*in full/);
    assert.match(problem('git branch --del feat/one'), /--del /);
    assert.match(problem('git commit --ame'), /--ame /);
  });

  test('a value where none belongs, and a missing one', () => {
    assert.match(problem('git push --force=yes'), /--force takes no value/);
    assert.match(problem('git commit -m'), /-m has no value/);
    assert.match(problem('git push --repo'), /--repo has no value/);
  });

  test('a command without a table', () => {
    assert.equal(knowsCommand('commit'), true);
    assert.equal(knowsCommand('update-ref'), false);
    assert.equal(knowsCommand('toString'), false);
    assert.match(parseCall('gc', []).problem, /git gc is not a command ckit reads/);
  });
});
